import { createHash } from "node:crypto";
import type { WorkerDescription } from "@alchemy.run/workerd";
import { dotAlchemyDirectory } from "alchemy/AlchemyContext";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Stack } from "alchemy/Stack";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Redacted from "effect/Redacted";
import type * as Scope from "effect/Scope";
import { syncApps, type AppToSync } from "./internal/AppsSync.ts";
import { type BoxSsh, openBoxSsh, openBoxSshForDelete } from "./internal/BoxSsh.ts";
import { bundleWorker, writeBundle } from "./internal/Bundle.ts";
import { compileOnBox, compileWorker } from "./internal/Compile.ts";
import {
  AppsSyncFailed,
  ChecksumError,
  CompileFailed,
  HostKeyMismatch,
  KitHostUnsupported,
  MigrationFailed,
  WorkerFeatureRefused,
} from "./internal/Errors.ts";
import { currentKitHost, ensureKit, kitReleaseUrl, pinnedKitChecksum } from "./internal/Kit.ts";
import { collectD1Migrations, type D1Migration } from "./internal/Migrations.ts";
import { toWrangler } from "./internal/Wrangler.ts";
import type { Providers } from "./Providers.ts";

/** Where a compile kit comes from, in place of the GitHub release of the pool's version. */
export interface KitSource {
  /**
   * A URL of the kit tarball, or, for a compile on the deploy machine, a
   * local directory holding an unpacked kit (an unreleased build).
   */
  source?: string;
  /** The kit tarball's SHA-256. Defaults to the one pinned for the version. */
  checksum?: string;
}

/** What {@link Apps} takes. */
export interface AppsProps {
  /** The box's address. */
  host: string;
  /**
   * The SSH user: root, or a user with passwordless `sudo`.
   * @default "root"
   */
  user?: string;
  /** The user's private key, in PEM. */
  privateKey: Redacted.Redacted<string>;
  /**
   * The box's SSH host key, `"<type> <base64>"`: pass the one
   * `Sproutd.Install` reports as `hostKey`, which it pinned or recorded on
   * first contact. A box that presents another key is refused with
   * `Sproutd.HostKeyMismatch` before anything runs on it. When it is unset,
   * the first connection records the key (trust on first use) and the rest of
   * the deploy holds to it.
   */
  hostKey?: string;
  /** The sproutd release the box runs: the version of the kit the apps are compiled with. */
  version: string;
  /** The folder `sproutd serve` watches, as `Sproutd.Install` reports it. */
  appsDir: string;
  /** The pool's name: the folder under `.alchemy/sproutd` the apps are built in. */
  pool: string;
  /**
   * Where apps are compiled: on the deploy machine with the kit, or on the box.
   * @default "local"
   */
  compile?: "local" | "box";
  /** Where the compile kit comes from, when it is not the release's. */
  kit?: KitSource;
  /** The Workers the pool hosts, as their pool collected them. */
  workers: WorkerDescription[];
  /**
   * The pool that claims the box, as `Sproutd.Install` reports it in
   * `owner`. A box another pool claims is refused with
   * `Sproutd.BoxClaimed`, and its apps are never removed.
   */
  owner?: string;
  /**
   * Whether this stack creates the box and deletes it (see
   * `Sproutd.Install`'s `ownsBox`): a box that does not answer at delete
   * time is then taken as gone with its Server.
   * @default false
   */
  ownsBox?: boolean;
}

/** What {@link Apps} produces. */
export interface AppsAttributes {
  /** The apps on the box, by name, with the hash of what each one was built from. */
  apps: Record<string, string>;
  /** A hash of every app's inputs: a change to any of them redeploys. */
  hash: string;
  /** The box's SSH host key the deploy held to, `"<type> <base64>"`. */
  hostKey: string;
}

/** The resource type of {@link Apps}. */
export interface Apps extends Resource<
  "Sproutd.Apps",
  AppsProps,
  AppsAttributes,
  never,
  Providers
> {}

/**
 * The Workers of one sproutd pool, compiled and hot-deployed onto its box.
 * Each deploy bundles every Worker as the workerd pool does, writes its
 * `wrangler.jsonc`, compiles it with the compile kit (on the deploy
 * machine, or on the box with `compile: "box"`), and syncs the apps over
 * SSH: a changed app is swapped in between requests, with no restart, and
 * a Worker that is gone is removed. Deleting it removes the apps; sproutd
 * keeps their data.
 *
 * It owns every app in the folder sproutd watches, not only the ones it
 * deployed: give one box one pool.
 *
 * A sproutd pool Layer (`SproutdHetzner.Server`, `SproutdSsh.Host`)
 * declares it: use one of those rather than this resource.
 *
 * ### Deploying apps
 * **Example:** The apps of a pool, after its install
 * ```typescript
 * const apps = yield* Sproutd.Apps("DefaultApps", {
 *   host: "203.0.113.10",
 *   privateKey: Redacted.make(key),
 *   version: "2026.12.22",
 *   appsDir: install.appsDir,
 *   pool: "rooms-dev-default",
 *   workers: pool.workers,
 * });
 * ```
 *
 * @resource
 * @product Apps
 */
export const Apps = Resource<Apps>("Sproutd.Apps");

/**
 * Where each app's release folder lives on the box, outside the watched
 * folder, as `Sproutd.Install` creates it.
 */
export const RELEASES_DIR = "/srv/sproutd/releases";

/** One app built on the deploy machine, before it is compiled. */
interface BuiltApp {
  readonly worker: WorkerDescription;
  /** The folder holding the bundle and its `wrangler.jsonc`. */
  readonly sourceDir: string;
  readonly wranglerPath: string;
  /** A hash of everything the app is built from. */
  readonly hash: string;
  /** The secrets the app's wrangler file leaves out, by binding name. */
  readonly secrets: Readonly<Record<string, Redacted.Redacted<string>>>;
}

const sha256 = (text: string) => Effect.sync(() => createHash("sha256").update(text).digest("hex"));

const userOf = (props: AppsProps) => props.user ?? "root";

const privateKeyOf = (props: AppsProps): string =>
  Redacted.isRedacted(props.privateKey)
    ? Redacted.value(props.privateKey)
    : String(props.privateKey as unknown);

/** A D1 migrations folder's `.sql` files, in name order. */
const readMigrationDir = (fs: FileSystem.FileSystem, path: Path.Path) => (dir: string) =>
  Effect.gen(function* () {
    const names = (yield* fs.readDirectory(dir)).filter((name) => name.endsWith(".sql")).sort();
    const migrations: D1Migration[] = [];
    for (const name of names) {
      migrations.push({ id: name, sql: yield* fs.readFileString(path.join(dir, name)) });
    }
    return migrations as ReadonlyArray<D1Migration>;
  }).pipe(
    Effect.mapError(
      (cause) =>
        new MigrationFailed({
          binding: dir,
          migration: "*",
          message: `reading the migrations in ${dir} failed: ${cause.message}`,
        }),
    ),
  );

/** Every file under `dir`, relative to it, sorted, with its content's hash. */
const hashTree = (dir: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const lines: string[] = [];
    const pending = [""];
    while (pending.length > 0) {
      const relative = pending.pop()!;
      for (const entry of yield* fs.readDirectoryEntries(path.join(dir, relative))) {
        const child = relative === "" ? entry.name : `${relative}/${entry.name}`;
        if (entry.type === "Directory") pending.push(child);
        else {
          const bytes = yield* fs.readFile(path.join(dir, child));
          lines.push(`${child}\0${createHash("sha256").update(bytes).digest("hex")}`);
        }
      }
    }
    return lines.sort().join("\n");
  });

/**
 * Bundle one Worker and write its `wrangler.jsonc` beside the bundle, in
 * `<root>/src/<name>`. Refuses what sproutd cannot run before anything
 * reaches the box.
 */
const buildApp = (
  worker: WorkerDescription,
  options: { readonly root: string; readonly stack: { name: string; stage: string } },
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    if (worker.main === undefined) {
      return yield* new WorkerFeatureRefused({
        worker: worker.id,
        feature: "assets-only",
        message:
          `Worker '${worker.id}' only serves assets. A sproutd app is a compiled module: ` +
          `give the Worker a \`main\` that serves them.`,
      });
    }
    const migrations = yield* collectD1Migrations(worker, readMigrationDir(fs, path));
    const bundle = (yield* bundleWorker(worker, options.stack, migrations))!;
    const sourceDir = path.join(options.root, "src", worker.name);
    yield* fs.remove(sourceDir, { recursive: true, force: true });
    const written = yield* writeBundle(bundle, sourceDir);
    const wrangler = yield* toWrangler(worker, { port: worker.port, mainPath: `./${written[0]}` });
    const text = `${JSON.stringify(wrangler.config, null, 2)}\n`;
    const wranglerPath = path.join(sourceDir, "wrangler.jsonc");
    yield* fs.writeFileString(wranglerPath, text);
    const secrets = Object.fromEntries(
      wrangler.secretNames.flatMap((name) =>
        worker.secrets[name] === undefined ? [] : [[name, worker.secrets[name]!] as const],
      ),
    );
    // A secret's value is part of the hash, so a new value redeploys; only its hash is kept.
    const secretHash = yield* sha256(
      Object.keys(secrets)
        .sort()
        .map((name) => `${name}=${Redacted.value(secrets[name]!)}`)
        .join("\n"),
    );
    const assets =
      worker.assets === undefined ? "" : yield* hashTree(path.resolve(worker.assets.directory));
    const hash = yield* sha256([bundle.hash, text, secretHash, assets].join("\n"));
    return { worker, sourceDir, wranglerPath, hash, secrets } satisfies BuiltApp;
  });

/** Copy a Worker's assets folder into its compiled app, beside the wrangler file. */
const copyAssets = (worker: WorkerDescription, appDir: string) =>
  Effect.gen(function* () {
    if (worker.assets === undefined) return;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const target = path.join(appDir, "assets");
    yield* fs.remove(target, { recursive: true, force: true });
    yield* fs.copy(path.resolve(worker.assets.directory), target);
  });

/** A file the pool could not read or write on the deploy machine, as the step that failed. */
const localFailure = (step: string) => (cause: { readonly message: string }) =>
  new AppsSyncFailed({ host: "localhost", step, message: `${step} failed: ${cause.message}` });

/** Put the release's kit on the box under the SSH user's cache, and resolve to its folder. */
const ensureKitOnBox = (ssh: BoxSsh, host: string, version: string, kit: KitSource | undefined) =>
  Effect.gen(function* () {
    const url = kit?.source ?? kitReleaseUrl(version);
    const checksum = (
      kit?.checksum ?? pinnedKitChecksum(version)
    )?.toLowerCase();
    if (checksum === undefined) {
      return yield* new ChecksumError({
        artifact: "kit",
        version,
        message:
          `No SHA-256 is pinned for the ${version} compile kit. Pass \`kit.checksum\` ` +
          `before the box downloads ${url}.`,
      });
    }
    if (!/^https?:\/\//.test(url)) {
      return yield* new KitHostUnsupported({
        host,
        supported: [],
        message: `compile: "box" downloads the kit on the box, so \`kit.source\` must be a URL, not '${url}'.`,
      });
    }
    const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;
    const dir = `$HOME/.cache/sproutd/kit-${version}`;
    const script = [
      "set -eu",
      `dir=${dir}`,
      'if [ -f "$dir/manifest.json" ]; then echo "kit=$dir"; exit 0; fi',
      "command -v bun >/dev/null 2>&1 || { echo 'compile: \"box\" runs the kit with bun, which is not on the PATH of the SSH user' >&2; exit 3; }",
      'tmp=$(mktemp -d "$HOME/.cache/sproutd-kit.XXXXXX" 2>/dev/null || { mkdir -p "$HOME/.cache"; mktemp -d "$HOME/.cache/sproutd-kit.XXXXXX"; })',
      "trap 'rm -rf \"$tmp\"' EXIT",
      `curl -fsSL -o "$tmp/kit.tar.gz" ${quote(url)}`,
      `echo ${quote(`${checksum}  `)}"$tmp/kit.tar.gz" | sha256sum -c - >/dev/null || { echo "the kit at ${url.replaceAll('"', "")} is not the pinned one" >&2; exit 4; }`,
      'mkdir -p "$tmp/x" && tar -xzf "$tmp/kit.tar.gz" -C "$tmp/x"',
      // The kit holds other manifests (its generation's): the kit's own is the one beside `compile`.
      'entry="$(find "$tmp/x" -maxdepth 2 -type f -name compile | head -n 1)"',
      'root="$(dirname "${entry:-$tmp/x/none}")"',
      '[ -f "$root/compile" ] && [ -f "$root/manifest.json" ] || { echo "the kit holds no compile entry beside its manifest" >&2; exit 5; }',
      'mkdir -p "$(dirname "$dir")" && rm -rf "$dir" && mv "$root" "$dir"',
      'echo "kit=$dir"',
    ].join("\n");
    const result = yield* ssh.exec(script).pipe(
      Effect.mapError(
        (error) =>
          new CompileFailed({
            worker: "*",
            exitCode: error.code ?? -1,
            stderr: error.stderr ?? error.message,
            message: `putting the ${version} compile kit on '${host}' failed: ${(error.stderr ?? error.message).trim()}`,
          }),
      ),
    );
    const line = result.stdout.split("\n").find((each) => each.startsWith("kit="));
    return line!.slice("kit=".length).trim();
  });

/**
 * The provider of {@link Apps}: build, compile and sync on reconcile;
 * remove every app on delete.
 *
 * @internal
 */
export const AppsProvider = () =>
  Provider.effect(
    Apps,
    Effect.gen(function* () {
      const stack = yield* Stack;
      const context = yield* Effect.context<
        | FileSystem.FileSystem
        | Path.Path
        | SecureRandom.SecureRandom
        | ChildProcessSpawner.ChildProcessSpawner
        | Scope.Scope
      >();
      const rootOf = (pool: string) =>
        Effect.gen(function* () {
          const path = yield* Path.Path;
          return path.resolve(yield* dotAlchemyDirectory, "sproutd", pool);
        });

      /** Build every Worker in name order; resolves to the apps and the hash of all of them. */
      const buildAll = (props: AppsProps) =>
        Effect.gen(function* () {
          const root = yield* rootOf(props.pool);
          const built: BuiltApp[] = [];
          for (const worker of [...props.workers].sort((a, b) => a.name.localeCompare(b.name))) {
            built.push(
              yield* buildApp(worker, {
                root,
                stack: { name: stack.name, stage: stack.stage },
              }),
            );
          }
          const hash = yield* sha256(
            [
              props.version,
              props.compile ?? "local",
              ...built.map((app) => `${app.worker.name}=${app.hash}`),
            ].join("\n"),
          );
          return { root, built, hash };
        });

      const reconcile = Effect.fn(function* ({
        news,
        output,
      }: {
        news: AppsProps;
        output: AppsAttributes | undefined;
      }) {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { root, built, hash } = yield* buildAll(news).pipe(
          Effect.catchTag("PlatformError", (cause) => Effect.fail(localFailure("bundle")(cause))),
        );
        const ssh = yield* openBoxSsh({
          host: news.host,
          user: userOf(news),
          privateKey: privateKeyOf(news),
          hostKey: news.hostKey ?? output?.hostKey,
        }).pipe(
          Effect.mapError((error) =>
            error instanceof HostKeyMismatch ? error : localFailure("open SSH")(error),
          ),
        );
        return yield* Effect.ensuring(
          Effect.gen(function* () {
            const box = news.compile === "box";
            let kitDir: string | undefined;
            if (box) {
              kitDir = yield* ensureKitOnBox(ssh, news.host, news.version, news.kit);
            } else {
              const host = currentKitHost();
              if (host === undefined) {
                return yield* new KitHostUnsupported({
                  host: `${process.platform}-${process.arch}`,
                  supported: ["linux-x64", "linux-arm64", "macos-arm64", "macos-x64"],
                  message:
                    `The compile kit does not run on ${process.platform}-${process.arch}. ` +
                    `Set \`compile: "box"\` to compile on the server.`,
                });
              }
              kitDir = yield* ensureKit({
                version: news.version,
                host,
                cacheDir: path.resolve(yield* dotAlchemyDirectory, "sproutd", "kits"),
                source: news.kit?.source,
                checksum: news.kit?.checksum,
              });
            }
            const apps: AppToSync[] = [];
            for (const app of built) {
              const outDir = path.join(root, "apps", app.worker.name);
              yield* fs
                .remove(outDir, { recursive: true, force: true })
                .pipe(Effect.mapError(localFailure("clean")));
              // One compile at a time: an Effect Worker's compile peaks at about 2.2 GiB.
              yield* box
                ? compileOnBox({
                    name: app.worker.name,
                    ssh,
                    wranglerPath: app.wranglerPath,
                    outDir,
                    kitDir,
                  })
                : compileWorker({
                    name: app.worker.name,
                    kitDir: kitDir!,
                    wranglerPath: app.wranglerPath,
                    outDir,
                    cacheDir: path.resolve(yield* dotAlchemyDirectory, "sproutd", "cache"),
                    maxConcurrent: 1,
                  });
              yield* copyAssets(app.worker, outDir).pipe(Effect.mapError(localFailure("assets")));
              apps.push({ name: app.worker.name, dir: outDir, secrets: app.secrets });
            }
            yield* syncApps({
              ssh,
              appsDir: news.appsDir,
              releasesDir: RELEASES_DIR,
              apps,
              removeMissing: true,
              ...(news.owner === undefined ? {} : { owner: news.owner }),
            });
            return {
              apps: Object.fromEntries(built.map((app) => [app.worker.name, app.hash])),
              hash,
              hostKey: ssh.hostKey,
            } satisfies AppsAttributes;
          }),
          ssh.close,
        );
      });

      // Deleting removes every app of the pool from the watched folder, and
      // fails when it cannot: a box that answers keeps its state row until its
      // apps are gone. A daemon that is not running needs no reload; a box
      // that no longer resolves (or does not answer, when the stack deletes
      // it) has nothing left to remove; a box another pool claims is left as
      // it is.
      const remove = Effect.fn(function* ({
        olds,
        output,
      }: {
        olds: AppsProps | undefined;
        output: AppsAttributes | undefined;
      }) {
        if (olds === undefined) return;
        const ssh = yield* openBoxSshForDelete({
          host: olds.host,
          user: userOf(olds),
          privateKey: privateKeyOf(olds),
          hostKey: olds.hostKey ?? output?.hostKey,
          ownsBox: olds.ownsBox,
        }).pipe(Effect.catchTag("Hetzner.SshError", (error) => Effect.fail(localFailure("open SSH")(error))));
        if (ssh === undefined) return;
        yield* Effect.ensuring(
          syncApps({
            ssh,
            appsDir: olds.appsDir,
            releasesDir: RELEASES_DIR,
            apps: [],
            removeMissing: true,
            daemonMayBeGone: true,
            ...(olds.owner === undefined ? {} : { owner: olds.owner }),
          }).pipe(
            Effect.catchTag("Sproutd.BoxClaimed", (claimed) =>
              Effect.logWarning(`${claimed.message} Its apps were left as they are.`),
            ),
          ),
          ssh.close,
        );
      });

      return Apps.Provider.of({
        stables: [],
        // Apps live on a box no API lists: an empty list is the honest answer.
        list: () => Effect.succeed([]),
        diff: Effect.fn(function* ({ news, olds, output }) {
          if (output === undefined || !isResolved(news)) return undefined;
          const previous = olds as AppsProps | undefined;
          if (previous !== undefined && news.host !== previous.host) {
            return { action: "replace" } as const;
          }
          // The Workers' code is not in the props: rebuild to see whether it changed.
          const { hash } = yield* buildAll(news as AppsProps).pipe(Effect.provideContext(context));
          return hash === output.hash ? undefined : ({ action: "update" } as const);
        }),
        reconcile: (input) =>
          reconcile({
            news: input.news as AppsProps,
            output: input.output as AppsAttributes | undefined,
          }).pipe(Effect.provideContext(context)),
        delete: (input) =>
          remove({
            olds: input.olds as AppsProps | undefined,
            output: input.output as AppsAttributes | undefined,
          }).pipe(Effect.provideContext(context)),
      });
    }),
  );
