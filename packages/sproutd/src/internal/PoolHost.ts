/**
 * What every sproutd pool Layer shares, whatever hosts its box: refuse what
 * sproutd does not run, place each Worker given the pool, and, once the pool
 * knows its Workers, bundle, compile and ship them (plan 2). A host only
 * declares the box and how to reach it.
 *
 * This is the skeleton: `locate`, the refusals, the runtime stub and the
 * `registerPool` path for Effect Workers are in place; `host`, which
 * wires Install, Compile and AppsSync, is a stub.
 *
 * Keep every heavy import (`@alchemy.run/hetzner`, the bundler, the kit)
 * behind the deploy-time branch and load it with a dynamic `import()`:
 * when the pool is provided inside a Worker's own Effect, this module is
 * bundled into the Worker, and sproutd must compile whatever stays in it.
 *
 * @internal
 */
import type { Worker, WorkerdRuntimeContext } from "@alchemy.run/workerd";
import { PoolHost } from "@alchemy.run/workerd";
import { WorkerTypeId } from "@alchemy.run/workerd/WorkerRuntime";
import type { Input } from "alchemy/Input";
import * as Output from "alchemy/Output";
import { Self } from "alchemy/Self";
import type { Stack } from "alchemy/Stack";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Redacted from "effect/Redacted";
import type { Providers } from "../Providers.ts";
import { PoolOptionRefused } from "./Errors.ts";
import { portOf, stackDnsLabel } from "./Naming.ts";
import { notImplemented } from "./Stub.ts";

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
 * A sproutd pool Layer: `box` declares the box the Workers run on, and how to
 * reach it, before any Worker is placed.
 */
export const makeSproutdPool = <Req = never>(options: {
  readonly label: string;
  readonly id: string;
  readonly settings: SproutdPoolSettings;
  /** Declares the box (a Server and its Firewall, or nothing for one you have) and returns how to reach it. */
  readonly box: (name: string) => Effect.Effect<SproutdBox, never, Req>;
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
        const box = yield* options.box(name);
        const url = Output.interpolate`http://${box.host}:${port}` as unknown as Input<string>;
        return { socket: { name: workerName, port }, box, url };
      });

      /** Place `worker` on the box, bind where it is onto it, and ship it. */
      const deploy = (worker: Worker): Effect.Effect<void> =>
        Effect.gen(function* () {
          const { socket, url } = yield* locate(
            worker.LogicalId,
            (worker.Props ?? {}) as { name?: string; port?: number },
          );
          yield* worker.bind`Pool`({
            placement: { pool: name, name: socket.name, port: socket.port, url: url as string },
          });
          // A6 fills this in: declare Install, bundle (`internal/Bundle.ts`),
          // write the wrangler file (`Wrangler.ts`), compile (`Kit.ts`, `Compile.ts`)
          // and sync (`AppsSync.ts`) once the pool knows every Worker.
          return yield* Effect.die(notImplemented("SproutdPool.host"));
        }).pipe(Effect.provide(context), Effect.orDie);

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
