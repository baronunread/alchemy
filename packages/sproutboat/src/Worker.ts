import type { Dependencies } from "alchemy/Dependencies";
import type { InputProps } from "alchemy/Input";
import type { Named, Tag } from "alchemy/Named";
import {
  Platform,
  type Main,
  type MainRpc,
  type MakeShape,
  type PlatformIdentity,
  type PlatformProps,
  type PlatformServices,
} from "alchemy/Platform";
import { isResourceOfType, type Resource, type ResourceClassLike } from "alchemy/Resource";
import type { Rpc } from "alchemy/Rpc";
import type { RuntimeContext } from "alchemy/RuntimeContext";
import type { Self as SelfService } from "alchemy/Self";
import { HostedExport } from "alchemy/Workers/HostedExport";
import type { WorkerBuildOptions } from "alchemy/Workers/Workerd/Bundle";
import { Request } from "alchemy/Workers/Workerd/Request";
import type { Config, ConfigError } from "effect/Config";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import type * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as Redacted from "effect/Redacted";
import { UnsupportedWorkerConfig } from "./Errors.ts";
import type { ModuleRule } from "./internal/Bundle.ts";
import type { Providers } from "./Providers.ts";
import type { MessagesProps } from "./Queues/EventSource.ts";
import type { WorkerBindingContract } from "./WorkerBinding.ts";
import {
  bindWorkerBindings,
  splitWorkerEnv,
  type WorkerBindingDeclaration,
  type WorkerBindingProps,
} from "./WorkerBindings.ts";
import { WorkerEnvironment, WorkerTypeId } from "./WorkerRuntime.ts";
import {
  makeWorkerRuntimeContext,
  type WorkerExport,
  type WorkerRuntimeContext,
} from "./WorkerRuntimeContext.ts";

export * from "./WorkerRuntime.ts";
export { Request } from "alchemy/Workers/Workerd/Request";

export const isWorker = <T>(value: T): value is T & Worker => isResourceOfType(value, WorkerTypeId);

/**
 * What a Worker's `env` holds: strings and JSON values, `Redacted` values
 * (deployed as secrets), `effect/Config` values (read when the stack is
 * deployed), and, on a Worker written without Effect, the KV
 * namespaces, R2 buckets, D1 databases, queues, Durable Object classes and
 * Workers it binds.
 */
export type WorkerEnv = Record<
  string,
  | string
  | number
  | boolean
  | null
  | readonly unknown[]
  | { readonly [key: string]: unknown }
  | Redacted.Redacted<string>
  | Config<unknown>
  | WorkerBindingDeclaration
>;

/** How a Worker written without Effect consumes a queue it binds in `env`. */
export type WorkerConsumes = { readonly [binding: string]: MessagesProps | true };

export interface WorkerProps extends PlatformProps {
  /**
   * The module whose default export is the Worker. An Effect Worker passes
   * `import.meta.url`; a Worker written without Effect passes the path of a
   * module that exports its handlers.
   */
  main?: string;
  /**
   * The app's name on Sproutboat Cloud: 3 to 51 lowercase letters, digits
   * and dashes, not starting or ending with a dash. The app is served at
   * `https://<name>.<team>.sproutboat.app`, and its Durable Objects and its
   * KV, D1, R2 and queue data are stored under it, so a Worker given another
   * name is another app and starts empty. A destroy keeps that data: with a
   * `name` set, a Worker deployed again under it reads the data again;
   * without one the name is generated, and a new deploy starts empty.
   * @default a name from the stack, stage and logical id
   */
  name?: string;
  /**
   * The compatibility date and flags the Worker runs with. Sproutboat Cloud
   * refuses a bundle built for a date before `2026-11-18`: an older date is
   * raised to it, with a warning.
   */
  compatibility?: {
    date?: string;
    flags?: string[];
  };
  /**
   * What the Worker finds in `env`. A string is a text binding, a `Redacted`
   * is a secret, and any other value is a JSON binding.
   *
   * On a Worker written without Effect an entry can also be a Sproutboat KV
   * Namespace, R2 Bucket, D1 Database, Queue, Worker or Durable Object class,
   * which its module reads as the Workers runtime's own client. An Effect
   * Worker binds these in its Construction phase instead.
   */
  env?: WorkerEnv;
  /**
   * Cron expressions, in UTC, that run the Worker's `scheduled` handler.
   * `Sproutboat.cron` declares one beside the code that handles it.
   */
  crons?: string[];
  /**
   * The queues a Worker written without Effect consumes with its `queue`
   * handler, by the name they have in `env`. An Effect Worker consumes with
   * `Sproutboat.Queues.consumeQueueMessages` instead.
   *
   * ```typescript
   * env: { JOBS: Sproutboat.Queues.Queue("Jobs") },
   * consumes: { JOBS: { batchSize: 5 } },
   * ```
   */
  consumes?: WorkerConsumes;
  /**
   * Bundler options, merged over Alchemy's defaults.
   *
   * A Worker written without Effect is built unminified unless `build.output.minify` says otherwise: the engine that
   * serves it, on the Cloud and in `alchemy dev`, cannot take a minified module that imports `cloudflare:workers`.
   */
  build?: WorkerBuildOptions;
  /**
   * Rules that upload files a module imports as modules of their own, of the
   * given type: Sproutboat Cloud takes `Text` modules, not `Data`.
   */
  rules?: ModuleRule[];
  /** Where `alchemy dev` serves the Worker. */
  dev?: {
    /** @default "localhost" */
    host?: string;
    /** @default a free port */
    port?: number;
  };
  /** @internal The declarations of a Worker written without Effect's `env`. */
  bindings?: WorkerBindingProps;
  /** @internal The Durable Object classes a Worker written without Effect's module exports. */
  durableObjects?: string[];
  /** @internal The classes the Worker's Construction phase exported. */
  exports?: Record<string, WorkerExport>;
}

export interface WorkerAttributes {
  /** The app's id, or its name until the Cloud reports one. `dev:`-prefixed in `alchemy dev`. */
  workerId: string;
  /** The app's name. */
  workerName: string;
  /** Where the app is served: `https://<name>.<team>.sproutboat.app`, or the local engine's URL in `alchemy dev`. */
  url: string | undefined;
  /** Every URL that serves the app. */
  urls: string[];
  /** The team the app belongs to (`dev` in `alchemy dev`). */
  teamId: string;
  /** The Durable Object classes the app hosts, by class name. */
  durableObjectNamespaces: Record<string, string>;
  /** The cron expressions the app runs on. */
  crons: string[];
  /** The names of the secrets this stack set, which a redeploy replaces and a removal deletes. */
  secretNames: string[];
  /** What the last deploy was built from, so an unchanged Worker is not uploaded again. */
  hash?: {
    /** Hash of the built code. */
    bundle: string | undefined;
    /** Hash of everything uploaded beside the code: bindings, vars, the compatibility date. */
    metadata?: string | undefined;
  };
}

export interface Worker extends Resource<
  WorkerTypeId,
  WorkerProps,
  WorkerAttributes,
  WorkerBindingContract,
  Providers
> {}

export type WorkerServices = Worker | Request | WorkerEnvironment | SelfService;

export type WorkerShape<Req = never> = Main<WorkerServices | Req> & MainRpc<WorkerServices | Req>;

/** The class a Worker lists under `objects`: a Durable Object class another program imports. */
export type WorkerHosted = ReadonlyArray<HostedExport & (new (_: never) => unknown)>;

/** The union of what the classes of a {@link WorkerHosted} list are instances of. */
export type WorkerHostedInstance<Hosted extends WorkerHosted> = Hosted[number] extends infer Class
  ? Class extends new (_: never) => infer Instance
    ? Instance
    : never
  : never;

/** What the classes of a {@link WorkerHosted} list need to be yielded. */
export type WorkerHostedServices<Hosted extends WorkerHosted> = Hosted[number] extends infer Class
  ? Class extends Effect.Effect<unknown, unknown, infer Services>
    ? Services
    : never
  : never;

/**
 * What a Worker hosts for other programs to bind, listed beside its id:
 *
 * ```typescript
 * export class Api extends Sproutboat.Worker<Api>()("Api", { objects: [Counter] }) {}
 * ```
 *
 * The Worker exports every class listed here, so its program does not yield
 * them. `entrypoints` is part of the Cloudflare layout and is refused:
 * Sproutboat Cloud serves a Worker's default export only.
 */
export interface WorkerHosts<Objects extends WorkerHosted> {
  /** Durable Objects the Worker hosts, bound with `Counter.from(Api)`. */
  objects: Objects;
}

/** A Worker lists a class whose implementation no Layer provided. */
export class WorkerHostedNotImplemented extends Data.TaggedError(
  "SproutboatWorkerHostedNotImplemented",
)<{
  worker: string;
  export: string;
  message: string;
}> {}

/**
 * The class `Sproutboat.Worker<Self, Shape>()(id, hosts)` returns: a tag
 * other Workers import to bind this one, implemented by the Layer `make` builds.
 */
export type WorkerTagClass<
  Self,
  Shape,
  Id extends string,
  Objects extends WorkerHosted,
> = Effect.Effect<
  Worker & Rpc<Self> & Dependencies<WorkerHostedInstance<Objects>>,
  never,
  Self | Providers
> &
  Named<Id> &
  PlatformIdentity<Id> & {
    new (_: never): MakeShape<Shape, WorkerShape> & Named<Id> & Tag<WorkerTypeId>;
    of(shape: Shape & WorkerShape): MakeShape<Shape, WorkerShape>;
    make<PropsReq = never, InitReq = never>(
      props:
        | InputProps<WorkerProps>
        | Effect.Effect<InputProps<WorkerProps>, ConfigError, PropsReq>,
      impl: Effect.Effect<Shape, ConfigError, InitReq>,
    ): Layer.Layer<
      Self,
      never,
      | Providers
      | Exclude<PropsReq | InitReq, Self | WorkerServices | Tag<WorkerTypeId>>
      // The Worker yields a listed class outside its program, so what one
      // declared with its implementation still needs is the Layer's to ask for.
      | Exclude<
          WorkerHostedServices<Objects>,
          Self | WorkerServices | Tag<WorkerTypeId> | WorkerHostedInstance<Objects>
        >
    >;
  };

const isWorkerHosts = (value: unknown): boolean =>
  typeof value === "object" &&
  value !== null &&
  !Effect.isEffect(value) &&
  (Array.isArray((value as { objects?: unknown }).objects) ||
    Array.isArray((value as { entrypoints?: unknown }).entrypoints));

/**
 * The program of a Worker declared with {@link WorkerHosts}: its own, then
 * each listed class its program did not already export. A class declared with
 * its implementation is yielded here; one implemented by a Layer was exported
 * when that Layer was built, so a missing one means the Layer is missing.
 */
const hostListed = (
  id: string,
  hosts: {
    objects?: ReadonlyArray<HostedExport & Effect.Effect<unknown>>;
    entrypoints?: ReadonlyArray<unknown>;
  },
  impl: Effect.Effect<unknown>,
) =>
  Effect.gen(function* () {
    if ((hosts.entrypoints?.length ?? 0) > 0) {
      // Sproutboat Cloud serves a Worker's default export only: a named entrypoint would be dropped silently.
      return yield* Effect.die(
        new UnsupportedWorkerConfig({
          message: `Worker "${id}" lists \`entrypoints\`. Named entrypoints are not supported: Sproutboat Cloud serves a Worker's default export only.`,
        }),
      );
    }
    const shape = yield* impl;
    const worker = yield* Worker;
    for (const hosted of hosts.objects ?? []) {
      const name = hosted[HostedExport];
      if (worker.exported(name)) continue;
      if ("make" in hosted) {
        return yield* Effect.die(
          new WorkerHostedNotImplemented({
            worker: id,
            export: name,
            message: `Worker "${id}" lists "${name}" but nothing implements it: provide the Layer \`${name}.make(...)\` builds to the Worker's program.`,
          }),
        );
      }
      yield* hosted;
    }
    return shape;
  });

/**
 * `main` as a path relative to `cwd` when it points inside `cwd`. State keeps
 * the Worker's props and a rebuild reads them again, so an absolute `main`
 * (such as `import.meta.url`) fails once the checkout that deployed it moves.
 */
const relativeMain = (main: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const cwd = yield* Effect.sync(() => process.cwd());
    const file = main.startsWith("file:") ? decodeURIComponent(new URL(main).pathname) : main;
    if (!path.isAbsolute(file)) return main;
    const relative = path.relative(cwd, file);
    return relative.startsWith("..") || path.isAbsolute(relative) ? main : relative;
  });

/**
 * A Worker on Sproutboat Cloud: a program uploaded as an app, with an URL
 * of its own under `sproutboat.app`, its bindings, and the Durable Object
 * classes it hosts.
 *
 * It has the two phases of `Cloudflare.Worker`, and the same code: the outer
 * Effect runs when the Stack deploys and when an isolate starts, where it
 * binds resources and resolves dependencies; it returns the handlers
 * (`fetch`, `queue`, `scheduled` and any RPC methods) that run once per
 * event. Moving a Worker between Cloudflare and Sproutboat is a rename of
 * `Cloudflare.Worker` to `Sproutboat.Worker`, and of the bindings
 * (`Cloudflare.KV.Namespace` to `Sproutboat.KV.Namespace`, and so on).
 *
 * The Worker is built with the bundler the Cloudflare provider uses and
 * uploaded as it is. `Sproutboat.providers()` deploys it to Sproutboat
 * Cloud, and `alchemy dev` runs it on Sproutboat's own engine. The
 * provider does not deploy assets, routes, custom domains, tail consumers,
 * limits, placement, named entrypoints or `prewarm`; they are not props.
 *
 * ### Declaring a Worker
 * **Example:** An Effect Worker
 * ```typescript
 * export default class Api extends Sproutboat.Worker<Api>()(
 *   "Api",
 *   { main: import.meta.url, name: "my-api", env: { GREETING: "hello" } },
 *   Effect.gen(function* () {
 *     return {
 *       fetch: Effect.gen(function* () {
 *         return HttpServerResponse.text("Hello, world!");
 *       }),
 *     };
 *   }),
 * ) {}
 * ```
 *
 * ### Binding a resource
 * **Example:** Reading and writing a KV namespace
 * ```typescript
 * export const Sessions = Sproutboat.KV.Namespace("Sessions");
 *
 * export default class Api extends Sproutboat.Worker<Api>()(
 *   "Api",
 *   { main: import.meta.url },
 *   Effect.gen(function* () {
 *     const sessions = yield* Sproutboat.KV.ReadWriteNamespace(Sessions);
 *     return {
 *       fetch: Effect.gen(function* () {
 *         yield* sessions.put("user-42", "signed-in");
 *         return HttpServerResponse.text((yield* sessions.get("user-42")) ?? "none");
 *       }),
 *     };
 *   }).pipe(Effect.provide(Sproutboat.KV.ReadWriteNamespaceBinding)),
 * ) {}
 * ```
 *
 * ### Hosting Durable Objects
 * **Example:** Listing the objects a Worker hosts
 * ```typescript
 * export class Api extends Sproutboat.Worker<Api>()("Api", { objects: [Counter] }) {}
 *
 * export default Api.make(
 *   { main: import.meta.url },
 *   Effect.gen(function* () {
 *     const counters = yield* Counter;
 *     return { fetch: Effect.succeed(HttpServerResponse.text("ok")) };
 *   }).pipe(Effect.provide(CounterLive)),
 * );
 * ```
 *
 * ### Deploying a Worker written without Effect
 * **Example:** A module that exports its own handlers and reads `env`
 * ```typescript
 * export const Legacy = Sproutboat.Worker("Legacy", {
 *   main: "./src/worker.ts",
 *   env: {
 *     SESSIONS: Sproutboat.KV.Namespace("Sessions"),
 *     DB: Sproutboat.D1.Database("Db"),
 *     JOBS: Sproutboat.Queues.Queue("Jobs"),
 *     GREETING: "hello",
 *   },
 *   consumes: { JOBS: { batchSize: 5 } },
 * });
 *
 * // src/worker.ts: `async fetch(request, env: LegacyEnv)`
 * export type LegacyEnv = Sproutboat.InferEnv<typeof Legacy>;
 * ```
 *
 * @resource
 * @product Workers
 * @category Workers & Compute
 */
export const Worker: {
  /** A Worker written without Effect: its `env` types what its module is handed. */
  <const Env extends WorkerEnv>(
    id: string,
    props: InputProps<Omit<WorkerProps, "env">> & { env: Env },
  ): Effect.Effect<Worker & { readonly "~alchemy/WorkerEnv": Env }, never, Providers>;
  (id: string, props: InputProps<WorkerProps>): Effect.Effect<Worker, never, Providers>;
} & ResourceClassLike<Worker> &
  Effect.Effect<Worker & WorkerRuntimeContext & RuntimeContext, never, Worker> & {
    <Self, Shape extends WorkerShape>(): {
      <const Id extends string>(id: Id): WorkerTagClass<Self, Shape, Id, []>;
      <const Id extends string, const Objects extends WorkerHosted>(
        id: Id,
        hosts: WorkerHosts<Objects>,
      ): WorkerTagClass<Self, Shape, Id, Objects>;
    };
    <Self>(): {
      /**
       * A tag with no RPC methods of its own, listing what the Worker hosts
       * for other programs to bind:
       *
       * ```typescript
       * export class Api extends Sproutboat.Worker<Api>()("Api", { objects: [Counter] }) {}
       * ```
       */
      <const Id extends string, const Objects extends WorkerHosted>(
        id: Id,
        hosts: WorkerHosts<Objects>,
      ): WorkerTagClass<Self, {}, Id, Objects>;
      /** A tag with no RPC methods of its own, implemented by the Layer `make` builds. */
      <const Id extends string>(id: Id): WorkerTagClass<Self, {}, Id, []>;
      <
        const Id extends string,
        Shape extends WorkerShape,
        Req extends WorkerServices | PlatformServices | Tag,
        PropsReq = never,
      >(
        id: Id,
        props:
          | InputProps<WorkerProps>
          | Effect.Effect<InputProps<WorkerProps>, ConfigError, PropsReq>,
        impl: Effect.Effect<Shape, ConfigError, Req>,
      ): Effect.Effect<Worker & Rpc<Self>, never, Providers | PropsReq> &
        Named<Id> &
        PlatformIdentity<Id> & {
          new (): MakeShape<Shape, WorkerShape> & Named<Id> & Tag<WorkerTypeId>;
        };
    };
    <
      const Id extends string,
      Shape extends WorkerShape,
      Req extends WorkerServices | PlatformServices,
    >(
      id: Id,
      props: InputProps<WorkerProps> | Effect.Effect<InputProps<WorkerProps>, ConfigError>,
      impl: Effect.Effect<Shape, ConfigError, Req>,
    ): Effect.Effect<Worker & Rpc<Shape>, never, Providers> & Named<Id> & PlatformIdentity<Id>;
  } = Platform(WorkerTypeId, {
  // A Worker written without Effect never runs `serve`: its `env` names what
  // its module is handed, and the Worker binds it here.
  // Read from the resource: it has the props `transformProps` made, which the hook's own argument has not.
  onCreate: (resource: Worker) => {
    const props = resource.Props as WorkerProps | undefined;
    return globalThis.__ALCHEMY_RUNTIME__ || props?.isExternal !== true
      ? Effect.void
      : bindWorkerBindings(resource, props.bindings, props.consumes);
  },
  // The declarations of `env` are bound, not passed, and name the classes its
  // module exports.
  transformProps: (id: string, props: WorkerProps | undefined) =>
    Effect.gen(function* () {
      if (globalThis.__ALCHEMY_RUNTIME__ || props === undefined) return props;
      // What the provider does not deploy is refused here, when the Worker is declared: a first deploy has no `diff`
      // to refuse it in, and nothing of the stack has been applied yet.
      const refused = unsupportedProps(props);
      if (refused.length > 0) {
        return yield* new UnsupportedWorkerConfig({
          message: `Worker "${id}" cannot be deployed to Sproutboat Cloud: ${refused.join("; ")}`,
        });
      }
      const main =
        typeof props.main === "string" && props.main !== ""
          ? { ...props, main: yield* relativeMain(props.main) }
          : props;
      if (main.env === undefined) return main;
      const { values, declarations, classes } = splitWorkerEnv(main.env);
      return Object.keys(declarations).length === 0
        ? main
        : { ...main, env: values, bindings: declarations, durableObjects: classes };
    }),
  createRuntimeContext: makeWorkerRuntimeContext,
  tagOptions: { is: isWorkerHosts, wrap: hostListed as never },
});

/**
 * Every prop of `Sproutboat.Worker`. A key of a `Record` over `keyof WorkerProps` cannot be left out or left over: the type
 * stops compiling, so the list is the type's.
 */
const WORKER_PROP_KEYS: Record<keyof WorkerProps, true> = {
  main: true,
  name: true,
  compatibility: true,
  env: true,
  crons: true,
  consumes: true,
  build: true,
  rules: true,
  dev: true,
  bindings: true,
  durableObjects: true,
  exports: true,
  isExternal: true,
};

/**
 * Props of a Worker that the provider does not deploy. The types of
 * {@link WorkerProps} do not offer them, so this covers a stack written
 * without types, a prop cast in, and what a Worker's program exports. They
 * are refused instead of being dropped silently, so a deploy never differs
 * from what the stack says.
 */
export const unsupportedProps = (props: WorkerProps): string[] => {
  const loose = props as Record<string, unknown>;
  const unsupported: string[] = [];
  const refuse = (condition: unknown, message: string) => {
    if (condition) unsupported.push(message);
  };
  const present = (key: string) => loose[key] !== undefined && loose[key] !== null;
  refuse(present("assets"), "`assets` (this provider does not deploy static assets)");
  refuse(
    Array.isArray(loose.routes) && loose.routes.length > 0,
    "`routes` (Cloudflare zone routes)",
  );
  refuse(present("domain"), "`domain` (custom domains are managed with `sproutboat domains`)");
  refuse(present("namespace"), "`namespace` (Workers for Platforms)");
  refuse(present("version"), "`version` (gradual deployments)");
  refuse(present("preview"), "`preview` (Preview Workers)");
  refuse(Array.isArray(loose.tailConsumers) && loose.tailConsumers.length > 0, "`tailConsumers`");
  refuse(
    Array.isArray(loose.streamingTailConsumers) && loose.streamingTailConsumers.length > 0,
    "`streamingTailConsumers`",
  );
  refuse(present("limits"), "`limits` (this provider does not set an app's limits)");
  refuse(present("placement"), "`placement` (Sproutboat Cloud places an app itself)");
  refuse(present("observability"), "`observability`");
  refuse(loose.logpush !== undefined, "`logpush`");
  refuse(present("cache"), "`cache`");
  refuse(
    typeof loose.entrypoints === "object" &&
      loose.entrypoints !== null &&
      Object.keys(loose.entrypoints).length > 0,
    "`entrypoints`",
  );
  // A Worker whose program lists `WorkerEntrypoint` classes exports them under `props.exports`. sproutd serves a Worker's
  // default export only, so a named entrypoint would be dropped silently.
  const namedEntrypoints = Object.entries(props.exports ?? {})
    .filter(([, value]) => (value as { kind?: string }).kind === "entrypoint")
    .map(([name]) => name);
  refuse(
    namedEntrypoints.length > 0,
    `named entrypoints (${namedEntrypoints.join(", ")}): Sproutboat Cloud serves a Worker's default export only`,
  );
  refuse(loose.prewarm, "`prewarm` (Construction runs on the first request on Sproutboat Cloud)");
  refuse(
    loose.workersDev !== undefined,
    "`workersDev` (there is no workers.dev; an app has its own URL)",
  );
  refuse(present("access"), "`access`");
  refuse(present("codeUpdateStrategy"), "`codeUpdateStrategy`");
  refuse(Array.isArray(loose.tags) && loose.tags.length > 0, "`tags` (apps have no tags)");
  // Everything else that is not a prop of Sproutboat.Worker. A prop `Cloudflare.Worker` gains later, or a typo, is refused too,
  // instead of being dropped without a word.
  for (const key of Object.keys(loose)) {
    if (key in WORKER_PROP_KEYS || loose[key] === undefined) continue;
    if (unsupported.some((message) => message.startsWith(`\`${key}\``))) continue;
    if (key === "script" || key === "bundle" || key === "vite" || key === "source") {
      unsupported.push(`\`${key}\` (${key} sources are not supported; give the Worker a \`main\`)`);
    } else {
      unsupported.push(`\`${key}\` (not a prop of Sproutboat.Worker)`);
    }
  }
  return unsupported;
};
