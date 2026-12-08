import type * as Docker from "@alchemy.run/docker";
import { Pool, PoolHost } from "@alchemy.run/workerd";
import type { Worker, WorkerDescription, WorkerdRuntimeContext } from "@alchemy.run/workerd";
import { WorkerTypeId } from "@alchemy.run/workerd/WorkerRuntime";
import { Action } from "alchemy/Action";
import { adopt } from "alchemy/AdoptPolicy";
import * as Output from "alchemy/Output";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import { Self } from "alchemy/Self";
import { Stack } from "alchemy/Stack";
import { sha256 } from "alchemy/Util/sha256";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import { Build } from "../Build.ts";
import { SPROUTD_CHECKSUMS } from "../Install.ts";
import {
  AppsSyncFailed,
  ChecksumError,
  ContainerNotReady,
  InstallFailed,
  PoolOptionRefused,
} from "../internal/Errors.ts";
import { portOf, shorten, stackDnsLabel } from "../internal/Naming.ts";
import {
  DEFAULT_SPROUTD_VERSION,
  checkWorkers,
  refuseUnsupported,
  type SproutdPoolSettings,
} from "../internal/PoolHost.ts";
import {
  APPS_DIR,
  CURRENT_LINK,
  DATA_DIR,
  INSTALL_DIR,
  SERVICE_USER,
  releaseUrl,
} from "../internal/Unit.ts";
import type { Providers } from "../Providers.ts";

/** Where `sproutd serve` listens inside the container, and the published port every Worker answers on. */
const LISTEN = "*:8787";
const LISTEN_PORT = 8787;

/**
 * The base image, pinned by digest: a rebuilt `ubuntu:24.04` must not change
 * what a pool runs without a change to this package. Bump it deliberately.
 */
const BASE_IMAGE =
  "ubuntu:24.04@sha256:168a88cc61bdd95c8f871e3903d4e0a525e340c2b28a70dadd6d1503ecc7c391";

/**
 * The daemon's uid, fixed below `SYS_UID_MAX`: the named volume is 0700 and
 * owned by it, and `useradd --system` would move it when the base adds a
 * system user.
 */
const SERVICE_UID = 990;

/** How long a deploy waits for a new container's `GET /ready`, in seconds. */
const READY_TIMEOUT_SECONDS = 60;

/** How often the deploy retries `/ready` while it waits, in milliseconds. */
const READY_INTERVAL_MS = 500;

/** How many `/ready` probes fit in {@link READY_TIMEOUT_SECONDS}. */
const READY_ATTEMPTS = Math.max(1, Math.ceil((READY_TIMEOUT_SECONDS * 1000) / READY_INTERVAL_MS));

/** A release version, as `Unit.ts` and `Build.ts` hold it: one safe path segment. */
const VERSION = /^[0-9A-Za-z][0-9A-Za-z._-]{0,63}$/;

/** What sproutd serves as an app id: letters, digits, `-` and `_`, at most 64. */
const APP_NAME = /^[A-Za-z0-9_-]{1,64}$/;

/** A shell-style variable name, as `secrets.env` holds them. */
const SECRET_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** The container was asked to run sproutd on a Docker engine that is not amd64. */
export class DockerArchitectureRefused extends Data.TaggedError(
  "Sproutd.DockerArchitectureRefused",
)<{
  /** The pool's logical id. */
  readonly pool: string;
  /** What the Docker engine reports as its architecture. */
  readonly architecture: string;
  readonly message: string;
}> {}

/** What `SproutdDocker.Container` takes beside the settings every sproutd pool has. */
export interface ContainerOptions extends SproutdPoolSettings {
  /**
   * Run on a Docker engine that is not amd64, under emulation. sproutd under
   * amd64 emulation is untested.
   * @default false
   */
  allowEmulation?: boolean;
  /**
   * The Docker engine or context to build and run on.
   * @default the active Docker context
   */
  context?: Docker.Docker.EngineRef;
}

/** Why `value` cannot name a release folder, or `undefined` when it can. */
const invalidVersion = (value: string): string | undefined =>
  VERSION.test(value)
    ? undefined
    : `'${value}' is not a sproutd release version: use the release's date, such as "2026.12.22".`;

/** `sproutd serve`'s argv, as `renderUnit` writes it. */
const serveArgs = (experimental: boolean, settings: SproutdPoolSettings): Array<string> => {
  const args = ["serve", APPS_DIR, "--data-dir", DATA_DIR, "-s", `http=${LISTEN}`];
  if (settings.memoryMb !== undefined) args.push("--memory-mb", String(settings.memoryMb));
  if (settings.cpuMs !== undefined) args.push("--cpu-ms", String(settings.cpuMs));
  if (settings.wallMs !== undefined) args.push("--wall-ms", String(settings.wallMs));
  if (settings.reapMs !== undefined) args.push("--reap-ms", String(settings.reapMs));
  if (settings.stopTimeout !== undefined) {
    args.push("--shutdown-delay-ms", String(Math.round(settings.stopTimeout * 1000)));
  }
  if (experimental) args.push("--experimental");
  return args;
};

/**
 * How long Docker waits for sproutd to exit: the unit's `TimeoutStopSec`, the
 * shutdown delay plus sproutd's drain and a margin.
 */
const stopSeconds = (settings: SproutdPoolSettings): number => {
  const shutdownDelayMs =
    settings.stopTimeout === undefined ? 5_000 : Math.round(settings.stopTimeout * 1000);
  return Math.ceil((shutdownDelayMs + 10_000 + 5_000) / 1000);
};

/** The image: the release unpacked as the install script unpacks it, and every app baked in. */
const dockerfile = (version: string): string => {
  const release = `${INSTALL_DIR}/${version}`;
  return (
    [
      `FROM ${BASE_IMAGE}`,
      "",
      `# The sproutd ${version} release, checked against the SHA-256 the pool pinned.`,
      "COPY sproutd.tar.gz /tmp/sproutd.tar.gz",
      "COPY sproutd.tar.gz.sha256 /tmp/sproutd.tar.gz.sha256",
      "RUN set -eu; \\",
      "    cd /tmp; \\",
      "    sha256sum -c sproutd.tar.gz.sha256; \\",
      `    release=${release}; \\`,
      `    mkdir -p "$release.new"; \\`,
      `    tar --no-same-owner -xzf sproutd.tar.gz -C "$release.new"; \\`,
      `    if [ ! -x "$release.new/sproutd" ]; then \\`,
      `      inner="$(find "$release.new" -mindepth 1 -maxdepth 2 \\( -type f -o -type l \\) -name sproutd | head -n 1)"; \\`,
      `      if [ -n "$inner" ]; then cp -a "$(dirname "$inner")/." "$release.new/"; fi; \\`,
      "    fi; \\",
      `    test -f "$release.new/sproutd"; \\`,
      `    chmod 0755 "$release.new" "$release.new/sproutd"; \\`,
      `    mv -T "$release.new" "$release"; \\`,
      `    ln -sfn "$release" ${CURRENT_LINK}; \\`,
      "    rm -f sproutd.tar.gz sproutd.tar.gz.sha256",
      "",
      "# The daemon runs as `sproutd`: root writes the apps, the daemon reads them.",
      "RUN set -eu; \\",
      `    useradd --uid ${SERVICE_UID} --system --user-group --home-dir ${DATA_DIR} --shell /usr/sbin/nologin ${SERVICE_USER}; \\`,
      `    install -d -m 0755 -o root -g ${SERVICE_USER} ${APPS_DIR} /srv/sproutd/releases; \\`,
      `    install -d -m 0700 -o ${SERVICE_USER} -g ${SERVICE_USER} ${DATA_DIR}`,
      "",
      "COPY apps/ /srv/sproutd/apps/",
      `RUN chown -R root:${SERVICE_USER} ${APPS_DIR} \\`,
      " && chmod -R u=rwX,g=rX,o= /srv/sproutd/apps",
      "",
      `USER ${SERVICE_USER}`,
      `WORKDIR ${DATA_DIR}`,
      `EXPOSE ${LISTEN_PORT}`,
      `ENTRYPOINT ["${CURRENT_LINK}/sproutd"]`,
    ].join("\n") + "\n"
  );
};

/** The release's bytes: downloaded when it is a URL, read when it is this machine's. */
const readRelease = (source: string) =>
  Effect.gen(function* () {
    if (/^https?:\/\//i.test(source)) {
      const response = yield* Effect.tryPromise({
        try: () => fetch(source),
        catch: (cause) =>
          new InstallFailed({
            host: "localhost",
            step: "download",
            message: `${source} could not be downloaded: ${messageOf(cause)}`,
          }),
      });
      if (!response.ok) {
        return yield* new InstallFailed({
          host: "localhost",
          step: "download",
          message: `${source} answered ${response.status} ${response.statusText}.`,
        });
      }
      const body = yield* Effect.tryPromise({
        try: () => response.arrayBuffer(),
        catch: (cause) =>
          new InstallFailed({
            host: "localhost",
            step: "download",
            message: `${source} could not be read: ${messageOf(cause)}`,
          }),
      });
      return new Uint8Array(body);
    }
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const file = path.isAbsolute(source) ? source : path.resolve(source);
    return yield* fs.readFile(file).pipe(
      Effect.mapError(
        (cause) =>
          new InstallFailed({
            host: "localhost",
            step: "read release",
            message: `${source} could not be read: ${messageOf(cause)}`,
          }),
      ),
    );
  });

const messageOf = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);

/** One app's `secrets.env`, as `AppsSync` writes it: one `NAME=VALUE` per line, or `""`. */
const secretsEnvOf = (app: {
  readonly name: string;
  readonly secrets: Readonly<Record<string, Redacted.Redacted<string>>>;
}) =>
  Effect.gen(function* () {
    const lines: Array<string> = [];
    for (const name of Object.keys(app.secrets).sort()) {
      if (!SECRET_NAME.test(name)) {
        return yield* new AppsSyncFailed({
          host: "localhost",
          app: app.name,
          step: "secrets",
          message:
            `A secret of app '${app.name}' is named '${name}', which is not a shell-style name ` +
            `(letters, digits and '_', not starting with a digit).`,
        });
      }
      const value = Redacted.value(app.secrets[name]!);
      if (value.includes("\n") || value.includes("\r") || value.includes("\0")) {
        return yield* new AppsSyncFailed({
          host: "localhost",
          app: app.name,
          step: "secrets",
          message: `Secret '${name}' of app '${app.name}' contains a newline or a NUL; secrets.env holds one 'NAME=VALUE' per line.`,
        });
      }
      lines.push(`${name}=${value}`);
    }
    return lines.length === 0 ? "" : `${lines.join("\n")}\n`;
  });

/**
 * Write the Docker build context: the release tarball checked against its
 * pinned SHA-256, the apps as the box would install them (each with its
 * `secrets.env`), and the Dockerfile. The compiled apps are rebuilt first
 * when this machine has no build of `hash` (a cleaned `.alchemy`, another
 * checkout).
 */
const materialize = (input: {
  readonly pool: string;
  readonly version: string;
  readonly hash: string;
  readonly workers: ReadonlyArray<WorkerDescription>;
  readonly source: string;
  readonly checksum: string;
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const apps = yield* Effect.promise(() => import("../internal/AppsBuild.ts"));
    const root = yield* apps.rootOf(input.pool);
    const stamp = yield* apps.readStamp(root);
    const buildInput = {
      pool: input.pool,
      version: input.version,
      workers: input.workers,
    };
    if (stamp !== input.hash) {
      const stack = yield* Stack;
      const { built } = yield* apps
        .buildAll(buildInput, { name: stack.name, stage: stack.stage })
        .pipe(
          Effect.catchTag("PlatformError", (cause) =>
            Effect.fail(apps.localFailure("bundle")(cause)),
          ),
        );
      yield* apps.compileAll({
        input: buildInput,
        root,
        built,
        hash: input.hash,
        host: "localhost",
      });
    }

    const dir = path.join(root, "docker");
    yield* Effect.gen(function* () {
      yield* fs.remove(dir, { recursive: true, force: true });
      yield* fs.makeDirectory(path.join(dir, "apps"), { recursive: true });
      yield* fs.writeFile(path.join(dir, "sproutd.tar.gz"), yield* readRelease(input.source));
      yield* fs.writeFileString(
        path.join(dir, "sproutd.tar.gz.sha256"),
        `${input.checksum}  sproutd.tar.gz\n`,
      );
      yield* fs.writeFileString(path.join(dir, "Dockerfile"), dockerfile(input.version));
      for (const app of yield* apps.appsToSync(root, input.workers)) {
        if (!APP_NAME.test(app.name)) {
          return yield* new AppsSyncFailed({
            host: "localhost",
            app: app.name,
            step: "read",
            message: `App '${app.name}' is not a name sproutd serves: use 1 to 64 letters, digits, '-' or '_'.`,
          });
        }
        const target = path.join(dir, "apps", app.name);
        yield* fs.copy(app.dir, target);
        const secrets = yield* secretsEnvOf(app);
        if (secrets !== "") {
          yield* fs.writeFileString(path.join(target, "secrets.env"), secrets, { mode: 0o600 });
        }
      }
    }).pipe(
      Effect.catchTag("PlatformError", (cause) =>
        Effect.fail(apps.localFailure("write docker context")(cause)),
      ),
    );
    return dir;
  });

/** The last lines of a container's log, or `""` when Docker cannot read them. */
const containerLogs = (
  docker: Docker.Docker["Service"],
  context: string | undefined,
  container: string,
): Effect.Effect<string> =>
  docker
    .run([
      ...(context === undefined ? [] : ["--context", context]),
      "logs",
      "--tail",
      "50",
      container,
    ])
    .pipe(
      Effect.map((output) => `${output.stdout}\n${output.stderr}`.trim()),
      Effect.catchTag("PlatformError", () => Effect.succeed("")),
    );

/**
 * Wait for a freshly started container to answer `GET /ready`, like the SSH
 * host waits for its unit. Docker replaces a container delete-first, so the
 * previous one is already gone: a container that never answers is removed and
 * the deploy fails with its last log lines.
 */
const waitReady = (input: {
  readonly docker: Docker.Docker["Service"];
  readonly context: string | undefined;
  readonly pool: string;
  /** The container to inspect and remove: its id, which no other deploy reuses. */
  readonly container: string;
  /** The container's name, for the failure message. */
  readonly name: string;
  readonly url: string;
}): Effect.Effect<void, ContainerNotReady, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const probe = HttpClient.get(input.url).pipe(
      // A sproutd that accepts the connection and never answers must not
      // hang the deploy: each probe gets its own bound.
      Effect.timeout(`${READY_INTERVAL_MS * 4} millis`),
      // A connection refused is what a container that is still starting
      // answers: keep polling instead of failing the deploy on it.
      Effect.map((response) => response.status === 200),
      Effect.orElseSucceed(() => false),
    );
    const ready = yield* probe.pipe(
      Effect.repeat({
        schedule: Schedule.spaced(`${READY_INTERVAL_MS} millis`),
        until: (answer) => answer,
        times: READY_ATTEMPTS - 1,
      }),
    );
    if (ready) return;
    const logs = yield* containerLogs(input.docker, input.context, input.container);
    // The failed container would keep the restart policy looping and hold its
    // ports; remove it so the next deploy starts clean.
    yield* input.docker.container
      .remove(input.container, true, input.context)
      .pipe(Effect.catchTag("PlatformError", () => Effect.void));
    return yield* new ContainerNotReady({
      pool: input.pool,
      container: input.name,
      url: input.url,
      timeoutSeconds: READY_TIMEOUT_SECONDS,
      logs,
      message:
        `The container '${input.name}' of pool '${input.pool}' did not answer ` +
        `${input.url} within ${READY_TIMEOUT_SECONDS} seconds. Its last log lines:\n` +
        `${logs === "" ? "(no output)" : logs}`,
    });
  });

/**
 * Remove the images this pool built before the one the container runs now.
 * Every image carries its deploy's app secrets, so keeping them keeps every
 * secret a past deploy ever had. Best effort: a prune that fails does not undo
 * a running deploy.
 *
 * The image the container runs is found by id, not by tag: a retag, or a tag
 * this code does not know, must never remove the image that is serving.
 */
const pruneImages = (
  docker: Docker.Docker["Service"],
  context: string | undefined,
  repo: string,
  container: string,
): Effect.Effect<void> =>
  Effect.gen(function* () {
    const engineContext = context === undefined ? [] : ["--context", context];
    const running = yield* docker.run([
      ...engineContext,
      "container",
      "inspect",
      "--format",
      "{{.Image}}",
      container,
    ]);
    const keep = running.stdout.trim().replace(/^sha256:/, "");
    if (keep === "") return;
    const listed = yield* docker.run([
      ...engineContext,
      "image",
      "ls",
      repo,
      "--format",
      "{{.ID}} {{.Tag}}",
    ]);
    const stale: Array<string> = [];
    for (const line of listed.stdout.split("\n")) {
      const [id, tag] = line.trim().split(/\s+/);
      // `docker image ls` prints a 12-character id, `{{.Image}}` the full one.
      if (id === undefined || tag === undefined || keep.startsWith(id)) continue;
      if (tag === "<none>") continue;
      stale.push(`${repo}:${tag}`);
    }
    if (stale.length === 0) return;
    yield* docker.image.remove(stale, true, context);
  }).pipe(Effect.catchTag("PlatformError", () => Effect.void));

/**
 * Run a sproutd pool in one local Docker container: the image is the sproutd
 * release with the compiled apps baked in, rebuilt on every deploy, and the
 * apps' data lives in a named volume. It is for trying a stack with no
 * server: a redeploy replaces the container, so there is no hot deploy.
 * sproutd's open mode runs code you trust and is not a sandbox.
 *
 * The image is `linux/amd64` and the engine must be amd64, or the pool must
 * opt into emulation with `allowEmulation: true`; sproutd under amd64
 * emulation is untested. Every Worker's port is published on `127.0.0.1`
 * only, so a Worker answers on this machine and not to the LAN.
 *
 * The pool waits for the container's `GET /ready` as part of the deploy, like
 * the SSH host waits for its unit. A container that never answers is removed
 * and the deploy fails with the last lines of its log; because the
 * replacement deletes the previous container first, nothing is serving until
 * the next deploy.
 *
 * Every app's `secrets.env` is baked into the image, so the image holds the
 * apps' secrets (the build context and image are local, 0600/root-owned, and
 * nothing is pushed to a registry). Each successful deploy removes the tag
 * the previous container ran, but Docker's build cache still holds the layers
 * of earlier builds, secrets included, until `docker builder prune` clears it.
 *
 * `retainData` (the default) keeps the named volume `sproutd-<name>` when the
 * pool is destroyed, so a later deploy finds the apps' data again. The volume
 * is adopted on that next deploy even though `destroy` dropped the state row.
 * Setting `name` to a volume that belongs to something else makes the pool
 * adopt that volume too.
 *
 * ### Running Workers locally
 * **Example:** One container on the local Docker engine
 * ```typescript
 * export const Default = SproutdDocker.Container("Default");
 * ```
 *
 * ### Keeping data across a destroy
 * **Example:** Destroy the pool but keep its named volume
 * ```typescript
 * export const Default = SproutdDocker.Container("Default", { retainData: true });
 * // `alchemy destroy`, then `alchemy deploy`: the apps' data is still there.
 * ```
 *
 * ### Removing the data
 * **Example:** Delete the named volume with the pool
 * ```typescript
 * export const Default = SproutdDocker.Container("Default", { retainData: false });
 * ```
 *
 * @layer
 * @provides Workerd.PoolHost
 * @product Docker
 */
export const Container = (
  id: string,
  options: ContainerOptions = {},
): Layer.Layer<PoolHost, never, Stack | Providers | Docker.Providers> =>
  Layer.effect(
    PoolHost,
    Effect.gen(function* () {
      const self = Option.getOrUndefined(yield* Effect.serviceOption(Self));
      const hostsSelf = self !== undefined && self.Type === WorkerTypeId;
      // Inside the deployed Worker the pool does nothing: the bundler folds
      // this flag to `true`, which drops the deploy-time code below.
      if (globalThis.__ALCHEMY_RUNTIME__) {
        return {
          id,
          host: () => Effect.void,
          locate: (logicalId) => Effect.succeed({ name: logicalId, url: "" }),
        } satisfies PoolHost["Service"];
      }

      yield* refuseUnsupported(id, options).pipe(Effect.orDie);

      const version = options.version ?? DEFAULT_SPROUTD_VERSION;
      const badVersion = invalidVersion(version);
      if (badVersion !== undefined) {
        return yield* Effect.die(
          new PoolOptionRefused({ pool: id, option: "version", message: badVersion }),
        );
      }
      if (options.compile === "box") {
        return yield* Effect.die(
          new PoolOptionRefused({
            pool: id,
            option: "compile",
            message:
              `Pool '${id}' asks to compile on the box. A sproutd pool in Docker compiles on the ` +
              `deploy machine: there is no box to reach over SSH. Leave out \`compile\`, or use ` +
              `SproutdHetzner.Server on a server.`,
          }),
        );
      }

      const docker = yield* Effect.promise(() => import("@alchemy.run/docker"));
      const engineContext =
        options.context === undefined ? undefined : docker.dockerEngineContextName(options.context);
      const context = yield* Effect.context<Stack | Providers | Docker.Providers>();
      // Named up front, so a Worker knows its pool without depending on a resource.
      const name = options.name ?? (yield* stackDnsLabel(id));
      const volumeName = yield* shorten(`sproutd-${name}`, 63);
      // Named here, not read back from the resources' attributes: `deploy`
      // runs after apply, where a resource's attributes do not resolve.
      const imageName = yield* shorten(`sproutd-${name}-image`, 63);
      const containerName = yield* shorten(`sproutd-${name}-app`, 63);

      /** The Docker engine is amd64, or emulation was allowed: sproutd has no other build. */
      const architecture = yield* Effect.cached(
        Effect.gen(function* () {
          const info = yield* (yield* docker.Docker).run([
            ...(engineContext === undefined ? [] : ["--context", engineContext]),
            "info",
            "--format",
            "{{.Architecture}}",
          ]);
          const actual = info.stdout.trim();
          if (options.allowEmulation !== true && actual !== "x86_64" && actual !== "amd64") {
            return yield* Effect.die(
              new DockerArchitectureRefused({
                pool: id,
                architecture: actual,
                message:
                  `Pool '${id}' runs on a '${actual}' Docker engine. The sproutd image is built ` +
                  `for amd64, and sproutd under amd64 emulation is untested: pass ` +
                  `\`allowEmulation: true\` to run it anyway, or use an amd64 Docker engine.`,
              }),
            );
          }
          // The check opens its own engine: the layer needs only the provider
          // collection, so a Worker can take the pool without Docker's client.
        }).pipe(Effect.provide(docker.DockerLive)),
      );

      /** Where a Worker is on the pool: its name and the loopback port it answers on. */
      const locate = Effect.fn(function* (
        logicalId: string,
        props: { name?: string; port?: number } = {},
      ) {
        const workerName = props.name ?? (yield* stackDnsLabel(logicalId));
        const port = props.port ?? (yield* portOf(workerName));
        return { name: workerName, port, url: `http://127.0.0.1:${port}` };
      });

      /** Place `worker` on the container, bind where it is onto it, and declare what serves it. */
      const deploy = (worker: Worker): Effect.Effect<void> =>
        Effect.gen(function* () {
          yield* architecture;
          const located = yield* locate(
            worker.LogicalId,
            (worker.Props ?? {}) as { name?: string; port?: number },
          );
          yield* worker.bind`Pool`({
            placement: {
              pool: name,
              name: located.name,
              port: located.port,
              url: located.url,
            },
          });
          const pool = yield* Pool(id, { name });
          yield* pool.bind`${worker.LogicalId}`({ workers: [worker.description] });
          // Checked before anything is built: a Worker sproutd cannot run stops
          // the deploy before a container is created.
          const experimental = pool.workers.pipe(Output.mapEffect(checkWorkers));
          const build = yield* Build(`${id}Build`, {
            pool: name,
            version,
            ...(options.kit === undefined ? {} : { kit: options.kit }),
            workers: pool.workers as unknown as WorkerDescription[],
          });
          const pinned =
            options.release?.checksum ??
            (Object.hasOwn(SPROUTD_CHECKSUMS, version) ? SPROUTD_CHECKSUMS[version] : undefined);
          const source = options.release?.source ?? releaseUrl(version);
          if (pinned === undefined) {
            return yield* Effect.die(
              new ChecksumError({
                artifact: "release",
                version,
                message:
                  `No SHA-256 is pinned for sproutd ${version}. Pass \`release.checksum\` before ` +
                  `the container installs ${source}.`,
              }),
            );
          }
          const checksum = pinned.toLowerCase();

          // One build context per deploy, rewritten whenever the apps change:
          // the image's `diff` runs it at plan time, its `reconcile` at apply.
          const dockerDir = Output.all(build.hash, pool.workers).pipe(
            Output.mapEffect(([hash, workers]) =>
              materialize({ pool: name, version, hash, workers, source, checksum }).pipe(
                Effect.orDie,
              ),
            ),
          );
          const imageTag = build.hash.pipe(
            Output.mapEffect((hash) => sha256(`${hash}\n${checksum}\n${dockerfile(version)}`)),
          );
          const image = yield* docker.Image(`${id}Image`, {
            name: imageName,
            build: {
              context: dockerDir as unknown as string,
              platform: "linux/amd64",
              // BuildKit stamps a fresh attestation manifest on every export,
              // even when every layer is a cache hit. The image's index digest
              // (what `docker image inspect` calls `Id`) then changes on each
              // build, so an unchanged pool plans an image update forever. This
              // image is local-only (`skipPush`), so the attestation has no
              // consumer and is safe to leave out.
              options: ["--provenance=false"],
            },
            // The tag moves with the apps, the release, the Dockerfile template
            // and the pinned base image: the Container only replaces when its
            // create args change, so a tag that covered the apps alone would
            // keep a stale image running after a package or release change.
            tag: imageTag,
            skipPush: true,
            ...(engineContext === undefined ? {} : { context: engineContext }),
          });
          // Adopt the volume this pool left behind: `retainData` keeps it
          // through `destroy`, which drops the state row, so the next deploy
          // finds a foreign volume under this pool's deterministic name and
          // must take it over instead of refusing.
          const data = yield* docker
            .Volume(`${id}Data`, {
              name: volumeName,
              ...(engineContext === undefined ? {} : { context: engineContext }),
            })
            .pipe(
              RemovalPolicy.retain(options.retainData !== false),
              adopt(options.retainData !== false),
            );
          const container = yield* docker.Container(`${id}Container`, {
            name: containerName,
            image: image.imageRef,
            ...(engineContext === undefined ? {} : { context: engineContext }),
            entrypoint: `${CURRENT_LINK}/sproutd`,
            command: experimental.pipe(
              Output.map((flag) => serveArgs(flag, options)),
            ) as unknown as Array<string>,
            user: SERVICE_USER,
            workingDirectory: DATA_DIR,
            // sproutd has one listener and routes by `Host`: every Worker's
            // port publishes it, on loopback only, so each Worker's `url`
            // answers and the pool is not reachable from the LAN.
            ports: pool.workers.pipe(
              Output.map((workers) =>
                [...new Set(workers.map((worker) => worker.port))].map((port) => ({
                  external: `127.0.0.1:${port}`,
                  internal: LISTEN_PORT,
                })),
              ),
            ) as unknown as Docker.Container.PortMapping[],
            volumes: [{ hostPath: data.name, containerPath: DATA_DIR }],
            stopTimeout: `${stopSeconds(options)} seconds`,
            // The SSH unit's confinement, as Docker expresses it: no
            // capability, no privilege escalation, a read-only root with a
            // writable `/tmp`, a pids cap, and tini reaping the daemon's
            // orphans. sproutd's open mode is not a sandbox, so this wrapper
            // is the only boundary.
            capDrop: ["ALL"],
            noNewPrivileges: true,
            readOnlyRootFilesystem: true,
            tmpfs: [{ path: "/tmp", mode: 0o1777 }],
            pidsLimit: 4096,
            init: true,
            // The unit's `Restart=on-failure`.
            restart: "on-failure",
            start: true,
          });
          // `docker start` returns before sproutd binds, and the container is
          // only created at apply: wait for `/ready` in an Action that runs
          // once it exists, so a container that never answers fails the deploy
          // with its last log lines, like the SSH host's install does. The
          // container id is the input, so the wait runs again only when the
          // container was actually replaced.
          const ready = Action(`${id}Ready`, (input: { container: string }) =>
            Effect.gen(function* () {
              // The layer names the provider collection, not the Docker
              // client; the context captured above carries the client.
              const engine = yield* docker.Docker;
              yield* waitReady({
                docker: engine,
                context: engineContext,
                pool: id,
                container: input.container,
                name: containerName,
                url: `${located.url}/ready`,
              }).pipe(Effect.provide(FetchHttpClient.layer));
              // Every image carries its deploy's secrets; keep only the one
              // the container runs.
              yield* pruneImages(engine, engineContext, imageName, input.container);
            }).pipe(Effect.provide(context)),
          );
          yield* ready({ container: container.id });
        }).pipe(Effect.provide(context), Effect.orDie) as Effect.Effect<void>;

      // The generic `Self` is the runtime whose Construction phase is running.
      // When it is a Worker, the pool was provided to that Worker's own Effect:
      // it hosts the Worker once the phase has run. A plain Worker has no phase:
      // its declaration calls `host`.
      if (hostsSelf) {
        yield* (self as unknown as WorkerdRuntimeContext).registerPool(deploy);
      }

      return {
        id,
        host: deploy,
        locate: (logicalId, props = {}) =>
          locate(logicalId, props).pipe(
            Effect.map(({ name, url }) => ({ name, url })),
            Effect.provide(context),
          ),
      } satisfies PoolHost["Service"];
    }),
  );
