import type * as cf from "@cloudflare/workers-types";
import type { Dependencies } from "alchemy/Dependencies";
import type { HttpEffect } from "alchemy/Http";
import type { Input } from "alchemy/Input";
import type { MainRpc, PlatformServices } from "alchemy/Platform";
import type { RuntimeContext } from "alchemy/RuntimeContext";
import { HostedExport } from "alchemy/Workers/HostedExport";
import { makeDurableObjectClass } from "alchemy/Workers/Workerd/DurableObjectClass";
import type { WebSocket } from "alchemy/Workers/Workerd/WebSocket";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type { HttpServerError } from "effect/http/HttpServerError";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import type * as HttpServerResponse from "effect/http/HttpServerResponse";
import type * as Layer from "effect/Layer";
import type { Scope } from "effect/Scope";
import { DurableObjectState, fromDurableObjectState } from "./DurableObjectState.ts";
import { makeRpcStub, type RpcErrorClass } from "./Rpc.ts";
import { Worker, WorkerEnvironment, type WorkerServices } from "./Worker.ts";
import type { WorkerRuntimeContext } from "./WorkerRuntimeContext.ts";

export { isDurableObjectExport, type DurableObjectExport } from "alchemy/Workers/DurableObject";

export type DurableObjectId = cf.DurableObjectId;
export type DurableObjectGetDurableObjectOptions = cf.DurableObjectNamespaceGetDurableObjectOptions;
export type AlarmInvocationInfo = cf.AlarmInvocationInfo;

const TypeId = "Sproutboat.DurableObject";
type TypeId = typeof TypeId;

export const isDurableObjectLike = (value: unknown): value is DurableObjectLike =>
  typeof value === "object" && (value as any)?.kind === TypeId;

export interface DurableObjectLike<Shape = any> {
  kind: TypeId;
  name: string;
  /** @internal phantom */
  className?: string;
  /** @internal phantom */
  scriptName?: Input<string>;
  /** @internal phantom */
  storage?: "sqlite" | "legacy-kv";
  /** @internal phantom */
  Shape?: Shape;
}

/**
 * A Durable Object class's namespace: what `yield* Counter` returns. Every
 * name is one instance, which the first call to it starts.
 */
export interface DurableObject<Shape = unknown> extends DurableObjectLike<Shape> {
  Type: TypeId;
  /** The namespace's logical id. */
  LogicalId: string;
  name: string;
  /** The instance named `name`. */
  getByName: (
    name: string,
    options?: DurableObjectGetDurableObjectOptions,
  ) => DurableObjectStub<Shape>;
  newUniqueId: () => DurableObjectId;
  idFromName: (name: string) => DurableObjectId;
  idFromString: (id: string) => DurableObjectId;
  get: (
    id: DurableObjectId,
    options?: DurableObjectGetDurableObjectOptions,
  ) => DurableObjectStub<Shape>;
}

export interface DurableObjectShape {
  fetch?: HttpEffect<DurableObjectState | RuntimeContext>;
  alarm?: (alarmInfo?: AlarmInvocationInfo) => Effect.Effect<void, never, RuntimeContext>;
  webSocketMessage?: (socket: WebSocket, message: string | ArrayBuffer) => Effect.Effect<void>;
  webSocketClose?: (
    socket: WebSocket,
    code: number,
    reason: string,
    wasClean: boolean,
  ) => Effect.Effect<void>;
  /**
   * Called when a hibernatable WebSocket errors. The runtime closes the
   * socket after this handler; use it to drop the peer's session state.
   */
  webSocketError?: (socket: WebSocket, error: unknown) => Effect.Effect<void>;
}

export type DurableObjectServices =
  | DurableObject
  | DurableObjectState
  | DurableObjectScope
  | WorkerServices
  | WorkerEnvironment
  | PlatformServices;

export interface DurableObjectProps {
  /**
   * The exported class's name, when it differs from the logical id. The
   * class's objects are stored under it, so renaming it starts them empty.
   * @default the logical id
   */
  className?: string;
  /**
   * Error classes the class's methods fail with: a stub's failed call is
   * rebuilt as an instance of the one whose `_tag` matches.
   */
  errors?: ReadonlyArray<RpcErrorClass> | undefined;
}

/** Props of a class declared in a Worker's `env`, for a Worker written without Effect. */
export interface DurableObjectBindingProps extends DurableObjectProps {
  /** The name of the Worker that hosts the class. Sproutboat Cloud refuses a class hosted by another Worker. */
  scriptName?: Input<string> | undefined;
  /** @default "sqlite" */
  storage?: "sqlite" | "legacy-kv" | undefined;
}

export interface DurableObjectClass extends Effect.Effect<DurableObject, never, DurableObject> {
  <Self, Shape>(): {
    <Name extends string>(
      name: Name,
      props?: DurableObjectProps,
    ): Effect.Effect<DurableObject<Self>, never, Worker | Self> &
      HostedExport & {
        new (_: never): Shape & {
          /** @internal */
          "~alchemy/name": Name;
        };
        /** The class as a Worker hosts it, by that Worker's name or declaration. A class another Worker hosts is refused on deploy. */
        from(scriptName: Input<string>): Effect.Effect<DurableObject<Self>, never, Worker>;
        from<Req = never>(
          worker: Dependencies<Self> | Effect.Effect<Dependencies<Self>, never, Req>,
        ): Effect.Effect<DurableObject<Self>, never, Worker | Req>;
        make<Req = never>(
          impl: Effect.Effect<
            Effect.Effect<Shape, never, RuntimeContext | DurableObjectState | Scope>,
            never,
            Req
          >,
        ): Layer.Layer<Self, never, Worker | Exclude<Req, DurableObjectServices>>;
      };
  };
  <Self>(): {
    <Shape extends MainRpc<DurableObjectState>, Req extends DurableObjectServices = never>(
      name: string,
      impl: Effect.Effect<
        Effect.Effect<Shape, never, RuntimeContext | DurableObjectState | Scope>,
        never,
        Req
      >,
    ): Effect.Effect<DurableObject<Self>, never, Worker> &
      HostedExport & {
        new (_: never): Shape;
      };
  };
  <Shape>(name: string, props?: DurableObjectBindingProps): DurableObjectLike<Shape>;
  <Shape, InitReq = never>(
    name: string,
    impl: Effect.Effect<Shape, never, DurableObjectServices | InitReq>,
  ): Effect.Effect<DurableObject<Shape>, never, Worker | Exclude<InitReq, DurableObjectServices>>;
  <Shape, InitReq = never>(
    name: string,
    props: DurableObjectProps,
    impl: Effect.Effect<Shape, never, DurableObjectServices | InitReq>,
  ): Effect.Effect<DurableObject<Shape>, never, Worker | Exclude<InitReq, DurableObjectServices>>;
}

export class DurableObjectScope extends Context.Service<DurableObjectScope, DurableObject>()(
  "Sproutboat.DurableObject",
) {}

/**
 * A Durable Object class on Sproutboat Cloud: one instance per name, each
 * with its own SQLite database, key-value storage, alarm and WebSockets.
 * A class belongs to the Worker that exports it.
 *
 * It has the two nested Effects of `Cloudflare.DurableObject`, and the same `objects` layout on its Worker. The outer
 * one runs when the Worker that hosts the class starts: it resolves the
 * instance's `state` and shared dependencies. The inner one runs each time
 * an instance is activated, and returns its RPC methods, `fetch`, `alarm`
 * and WebSocket handlers. An instance is removed from memory after 10
 * seconds without an event, and the inner Effect runs again on the next.
 *
 * Dropping a class from a Worker does not delete its objects: the upload carries no deletion.
 * Destroying the Worker does not either, and there is no API to delete them yet: they stay under
 * the app's name, and a Worker with a fixed `name` that is deployed again finds them.
 *
 * A Worker hosts a class by yielding it, and calls an instance through the
 * namespace that returns.
 *
 * ### Declaring a Durable Object
 * **Example:** A counter that survives restarts
 * ```typescript
 * export default class Counter extends Sproutboat.DurableObject<Counter>()(
 *   "Counter",
 *   Effect.gen(function* () {
 *     const state = yield* Sproutboat.DurableObjectState;
 *
 *     return Effect.gen(function* () {
 *       let count = (yield* state.storage.get<number>("count")) ?? 0;
 *
 *       return {
 *         increment: () =>
 *           Effect.gen(function* () {
 *             count += 1;
 *             yield* state.storage.put("count", count);
 *             return count;
 *           }),
 *         get: () => Effect.succeed(count),
 *       };
 *     });
 *   }),
 * ) {}
 * ```
 *
 * ### Calling a Durable Object
 * **Example:** From the Worker that hosts it
 * ```typescript
 * export default class Api extends Sproutboat.Worker<Api>()(
 *   "Api",
 *   { main: import.meta.url },
 *   Effect.gen(function* () {
 *     const counters = yield* Counter;
 *
 *     return {
 *       fetch: Effect.gen(function* () {
 *         const count = yield* counters.getByName("visits").increment();
 *         return HttpServerResponse.text(String(count));
 *       }),
 *     };
 *   }),
 * ) {}
 * ```
 *
 * **Example:** The class a Worker lists under `objects`
 * ```typescript
 * export class Api extends Sproutboat.Worker<Api>()("Api", { objects: [Counter] }) {}
 * ```
 *
 * ### Using SQL
 * **Example:** A table of the instance's own
 * ```typescript
 * export default class Notes extends Sproutboat.DurableObject<Notes>()(
 *   "Notes",
 *   Effect.gen(function* () {
 *     const state = yield* Sproutboat.DurableObjectState;
 *
 *     return Effect.gen(function* () {
 *       yield* state.storage.sql.exec("CREATE TABLE IF NOT EXISTS notes (text TEXT)");
 *
 *       return {
 *         add: (text: string) =>
 *           state.storage.sql.exec("INSERT INTO notes (text) VALUES (?)", text),
 *       };
 *     });
 *   }),
 * ) {}
 * ```
 *
 * ### Declaring and implementing separately
 * **Example:** A declaration callers import, and its implementation
 * ```typescript
 * export class Counter extends Sproutboat.DurableObject<
 *   Counter,
 *   { get: () => Effect.Effect<number> }
 * >()("Counter") {}
 *
 * export const CounterLive = Counter.make(
 *   Effect.gen(function* () {
 *     const state = yield* Sproutboat.DurableObjectState;
 *     return Effect.gen(function* () {
 *       return {
 *         get: () => state.storage.get<number>("count").pipe(Effect.map((n) => n ?? 0)),
 *       };
 *     });
 *   }),
 * );
 * ```
 *
 * @resource
 * @product Durable Objects
 * @category Workers & Compute
 */
export const DurableObject: DurableObjectClass = makeDurableObjectClass<
  Worker & WorkerRuntimeContext,
  DurableObjectProps,
  {}
>({
  typeId: TypeId,
  scope: DurableObjectScope,
  host: Worker,
  state: DurableObjectState,
  // everything is lazy, so this should build a proper mock
  planState: () => fromDurableObjectState({ storage: {} } as any),
  stub: makeRpcStub,
  binding: ({ namespace, className, scriptName }) => ({
    bindings: [
      {
        type: "durable_object_namespace",
        name: namespace,
        className,
        scriptName,
      },
    ],
  }),
  extend: () => ({}),
  external: (name, props) => ({
    kind: TypeId,
    name,
    className: props?.className || name,
    scriptName: (props as DurableObjectBindingProps | undefined)?.scriptName,
    storage: (props as DurableObjectBindingProps | undefined)?.storage,
  }),
  scriptNameOf: (worker) => (worker as Worker).workerName,
});

export type DurableObjectStub<Shape> = {
  [key in keyof Shape]: Shape[key];
} & {
  fetch: (
    request: HttpServerRequest.HttpServerRequest,
  ) => Effect.Effect<HttpServerResponse.HttpServerResponse, HttpServerError, never>;
};
