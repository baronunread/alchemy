/**
 * What every sproutd pool Layer shares, whatever hosts its box: refuse what
 * sproutd does not run, place each Worker given the pool, and, once the pool
 * knows its Workers, bundle, compile and ship them (plan 2). A host only
 * declares the box and how to reach it.
 *
 * `host` places a Worker, binds where it is onto it, and declares what
 * serves it: the Workers of the pool are collected on a `Workerd.Pool`,
 * checked against what sproutd runs, then `Sproutd.Build` compiles every
 * Worker for the version, `Sproutd.Install` puts that version on the box
 * (only once every app compiled), and `Sproutd.Apps` hot-deploys them.
 *
 * Keep every heavy import (`@alchemy.run/hetzner`, the bundler, the kit)
 * behind the deploy-time branch and load it with a dynamic `import()`:
 * when the pool is provided inside a Worker's own Effect, this module is
 * bundled into the Worker, and sproutd must compile whatever stays in it.
 *
 * @internal
 */
import type { Worker, WorkerdRuntimeContext } from "@alchemy.run/workerd";
import { Pool, PoolHost } from "@alchemy.run/workerd";
import type { WorkerDescription } from "@alchemy.run/workerd";
import { WorkerTypeId } from "@alchemy.run/workerd/WorkerRuntime";
import type { Input } from "alchemy/Input";
import * as Output from "alchemy/Output";
import { Self } from "alchemy/Self";
import type { Stack } from "alchemy/Stack";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Redacted from "effect/Redacted";
import { Apps, type KitSource } from "../Apps.ts";
import { Build } from "../Build.ts";
import { Install, type InstallProps } from "../Install.ts";
import type { Providers } from "../Providers.ts";
import { PoolOptionRefused } from "./Errors.ts";
import { portOf, stackDnsLabel } from "./Naming.ts";
import { checkPool, toWrangler } from "./Wrangler.ts";

/**
 * The sproutd release a pool installs when it names none. Its checksum is
 * pinned in `SPROUTD_CHECKSUMS` once it is released; until then a pool
 * passes `release.checksum`.
 */
export const DEFAULT_SPROUTD_VERSION = "2026.12.22";

/** The settings every sproutd pool takes, whatever hosts its box. */
export interface SproutdPoolSettings {
  /**
   * The name the pool is known by.
   * @default ${stack}-${stage}-${id}
   */
  name?: string;
  /**
   * The sproutd release the box runs, as a date version such as `"2026.12.22"`.
   * Changing it recompiles every app.
   */
  version?: string;
  /**
   * How long a box that is asked to stop takes to drain before it exits,
   * in seconds. Maps to `--shutdown-delay-ms` plus the drain.
   * @default 8
   */
  stopTimeout?: number;
  /** Memory an app may use, in MiB. */
  memoryMb?: number;
  /** CPU time one request may use, in milliseconds. */
  cpuMs?: number;
  /** Wall-clock time one request may take, in milliseconds. */
  wallMs?: number;
  /** How long an idle app keeps its memory before sproutd reclaims it, in milliseconds. */
  reapMs?: number;
  /**
   * Where apps are compiled: on the machine that runs the deploy with the
   * compile kit, or on the box. Compile on the box when the kit does not
   * support the deploy machine, or when it is too small.
   * @default "local"
   */
  compile?: "local" | "box";
  /**
   * Where the sproutd release comes from, when it is not the GitHub release
   * of `version`: an unreleased build, or a mirror the box can reach.
   */
  release?: {
    /** A URL of the release tarball the box downloads. */
    source?: string;
    /** The tarball's SHA-256. Defaults to the one pinned for `version`. */
    checksum?: string;
  };
  /** Where the compile kit comes from, when it is not the release's. */
  kit?: KitSource;
  /**
   * Keep the apps' data on the box when the pool is destroyed.
   * @default true
   */
  retainData?: boolean;
  /** Refused: a sproutd pool is one box. Leave it out or give `1`. */
  replicas?: number;
  /** Refused: sproutd has no TLS. Put a proxy or a load balancer in front. */
  tls?: unknown;
}

/** How to reach the box a pool runs on, as its host declared it. */
export interface SproutdBox {
  /** The box's address. */
  readonly host: Input<string>;
  /** The SSH user: root, or a user with passwordless `sudo`. */
  readonly user: string;
  /** The user's private key. */
  readonly privateKey: Input<Redacted.Redacted<string>>;
  /**
   * The box's SSH host key, `"<type> <base64>"`, when its host knows it. A box
   * a host creates has none until it is first reached: `Sproutd.Install`
   * records the key on that first deploy (trust on first use), and the apps
   * and the delete hold to it.
   */
  readonly hostKey?: Input<string> | undefined;
  /**
   * Whether the pool's host creates the box and deletes it with the stack (a
   * Hetzner Server): a box that does not answer SSH at delete time is then
   * taken as gone with it. A box you have is never assumed gone.
   */
  readonly ownsBox?: boolean | undefined;
}

/** Refuse the settings sproutd cannot honour, before anything is created. */
export const refuseUnsupported = (id: string, settings: SproutdPoolSettings) =>
  Effect.gen(function* () {
    if (settings.replicas !== undefined && settings.replicas !== 1) {
      return yield* new PoolOptionRefused({
        pool: id,
        option: "replicas",
        message:
          `Pool '${id}' asks for ${settings.replicas} replicas. A sproutd pool is one box: ` +
          `leave out \`replicas\`, or use WorkerdHetzner.ServerPool for a cluster.`,
      });
    }
    if (settings.tls !== undefined) {
      return yield* new PoolOptionRefused({
        pool: id,
        option: "tls",
        message:
          `Pool '${id}' sets \`tls\`. sproutd serves plain HTTP: put a proxy in front of it, ` +
          `such as a Hetzner Load Balancer with a managed certificate.`,
      });
    }
  });

/**
 * Check the Workers of a pool against what sproutd runs, and resolve to
 * whether `sproutd serve` needs `--experimental` for them. A refusal is a
 * defect that names the Worker and the binding: the deploy stops before
 * sproutd is installed or any app is touched.
 */
export const checkWorkers = (workers: ReadonlyArray<WorkerDescription>) =>
  Effect.gen(function* () {
    yield* checkPool(workers);
    let experimental = false;
    const warnings = new Set<string>();
    for (const worker of workers) {
      const output = yield* toWrangler(worker, { port: worker.port, mainPath: "./index.js" });
      experimental ||= output.experimental;
      for (const warning of output.warnings) warnings.add(warning);
    }
    // What sproutd serves differently from Cloudflare is not a refusal: the
    // deploy goes on, and says so at plan and at apply.
    for (const warning of warnings) yield* Effect.logWarning(warning);
    return experimental;
  }).pipe(Effect.orDie);

/** The `Sproutd.Install` a pool declares for its box, from its settings. */
export const installProps = (
  settings: SproutdPoolSettings,
  box: { readonly user: string; readonly ownsBox?: boolean | undefined },
): Omit<InstallProps, "host" | "privateKey" | "experimental"> => {
  const limits = {
    memoryMb: settings.memoryMb,
    cpuMs: settings.cpuMs,
    wallMs: settings.wallMs,
    reapMs: settings.reapMs,
  };
  const anyLimit = Object.values(limits).some((value) => value !== undefined);
  return {
    user: box.user,
    version: settings.version ?? DEFAULT_SPROUTD_VERSION,
    ...(settings.release?.checksum === undefined ? {} : { checksum: settings.release.checksum }),
    ...(settings.release?.source === undefined ? {} : { source: settings.release.source }),
    ...(anyLimit ? { limits } : {}),
    ...(settings.stopTimeout === undefined
      ? {}
      : { shutdownDelayMs: Math.round(settings.stopTimeout * 1000) }),
    ...(settings.retainData === undefined ? {} : { retainData: settings.retainData }),
    ...(box.ownsBox === true ? { ownsBox: true } : {}),
  };
};

/**
 * A sproutd pool Layer: `box` declares the box the Workers run on, and how to
 * reach it, before any Worker is placed.
 */
export const makeSproutdPool = <Req = never>(options: {
  readonly label: string;
  readonly id: string;
  readonly settings: SproutdPoolSettings;
  /** Declares the box (a Server and its Firewall, or nothing for one you have) and returns how to reach it. */
  readonly box: (name: string) => Effect.Effect<SproutdBox, never, Req>;
  /** Why a Worker's port cannot be served on this box, or `undefined` when it can. */
  readonly checkPort?: (port: number) => string | undefined;
}): Layer.Layer<PoolHost, never, Stack | Providers | Req> =>
  Layer.effect(
    PoolHost,
    Effect.gen(function* () {
      const self = Option.getOrUndefined(yield* Effect.serviceOption(Self));
      const hostsSelf = self !== undefined && self.Type === WorkerTypeId;
      // Inside the deployed Worker the pool does nothing: the bundler folds
      // this flag to `true`, which drops the deploy-time code below.
      if (globalThis.__ALCHEMY_RUNTIME__) {
        return {
          id: options.id,
          host: () => Effect.void,
          locate: (logicalId) => Effect.succeed({ name: logicalId, url: "" }),
        } satisfies PoolHost["Service"];
      }
      yield* refuseUnsupported(options.id, options.settings).pipe(Effect.orDie);
      // Named up front, so a Worker knows its pool without depending on a resource.
      const name = options.settings.name ?? (yield* stackDnsLabel(options.id));
      const context = yield* Effect.context<Stack | Providers | Req>();

      /** Where the Worker `logicalId` is on the box: its name, its own port and its address. */
      const locate = Effect.fn(function* (
        logicalId: string,
        props: { name?: string; port?: number },
      ) {
        const workerName = props.name ?? (yield* stackDnsLabel(logicalId));
        const port = props.port ?? (yield* portOf(workerName));
        const refused = options.checkPort?.(port);
        if (refused !== undefined) {
          return yield* Effect.die(
            new PoolOptionRefused({
              pool: options.id,
              option: "port",
              message: `Worker '${logicalId}' of ${options.label} '${options.id}': ${refused}`,
            }),
          );
        }
        const box = yield* options.box(name);
        const url = Output.interpolate`http://${box.host}:${port}` as unknown as Input<string>;
        return { socket: { name: workerName, port }, box, url };
      });

      /** Place `worker` on the box, bind where it is onto it, and declare what serves it. */
      const deploy = (worker: Worker): Effect.Effect<void> =>
        Effect.gen(function* () {
          const { socket, url, box } = yield* locate(
            worker.LogicalId,
            (worker.Props ?? {}) as { name?: string; port?: number },
          );
          yield* worker.bind`Pool`({
            placement: { pool: name, name: socket.name, port: socket.port, url: url as string },
          });
          // The Workers of the pool, collected from every Worker given it.
          const pool = yield* Pool(options.id, { name });
          yield* pool.bind`${worker.LogicalId}`({ workers: [worker.description] });
          // Checked before the install: a Worker sproutd cannot run stops the
          // deploy before anything is written to the box.
          const experimental = pool.workers.pipe(Output.mapEffect(checkWorkers));
          const compile = options.settings.compile;
          const version = options.settings.version ?? DEFAULT_SPROUTD_VERSION;
          // Every app compiled for the version before the install switches the
          // box to it: a kit that cannot be fetched or an app that does not
          // compile leaves the box serving the version it runs.
          const build = yield* Build(`${options.id}Build`, {
            pool: name,
            version,
            ...(compile === undefined ? {} : { compile }),
            ...(options.settings.kit === undefined ? {} : { kit: options.settings.kit }),
            workers: pool.workers as unknown as WorkerDescription[],
            ...(compile === "box"
              ? {
                  host: box.host as unknown as string,
                  user: box.user,
                  privateKey: box.privateKey as unknown as Redacted.Redacted<string>,
                  ...(box.hostKey === undefined
                    ? {}
                    : { hostKey: box.hostKey as unknown as string }),
                }
              : {}),
          });
          const install = yield* Install(`${options.id}Install`, {
            ...installProps(options.settings, box),
            // The build's version: the install waits for every app to compile.
            version: build.version as unknown as string,
            host: box.host as unknown as string,
            privateKey: box.privateKey as unknown as Redacted.Redacted<string>,
            // A compile on the box was first contact: hold the install to the key it recorded.
            ...(box.hostKey !== undefined
              ? { hostKey: box.hostKey as unknown as string }
              : compile === "box"
                ? { hostKey: build.hostKey as unknown as string }
                : {}),
            experimental: experimental as unknown as boolean,
          });
          yield* Apps(`${options.id}Apps`, {
            host: box.host as unknown as string,
            user: box.user,
            privateKey: box.privateKey as unknown as Redacted.Redacted<string>,
            // The key the host pins, else the one the install recorded, so the
            // apps are shipped to the box that was installed on and to no other.
            hostKey: (box.hostKey ?? install.hostKey) as unknown as string,
            // The install's own version, not the setting: a new version waits
            // for the install to switch, and the apps are compiled for it.
            version: install.version,
            appsDir: install.appsDir,
            // One box, one pool: the apps hold to the claim the install made.
            owner: install.owner,
            ...(box.ownsBox === true ? { ownsBox: true } : {}),
            pool: name,
            ...(options.settings.compile === undefined
              ? {}
              : { compile: options.settings.compile }),
            ...(options.settings.kit === undefined ? {} : { kit: options.settings.kit }),
            workers: pool.workers as unknown as WorkerDescription[],
            build: build.hash as unknown as string,
          });
        }).pipe(Effect.provide(context), Effect.orDie) as Effect.Effect<void>;

      // The generic `Self` is the runtime whose Construction phase is running.
      // When it is a Worker, the pool was provided to that Worker's own Effect:
      // it hosts the Worker once the phase has run. A plain Worker has no phase:
      // its declaration calls `host`.
      if (hostsSelf) {
        yield* (self as unknown as WorkerdRuntimeContext).registerPool(deploy);
      }

      return {
        id: options.id,
        host: deploy,
        locate: (logicalId, props = {}) =>
          locate(logicalId, props).pipe(
            Effect.map(({ socket, url }) => ({ name: socket.name, url })),
            Effect.provide(context),
          ),
      } satisfies PoolHost["Service"];
    }),
  );
