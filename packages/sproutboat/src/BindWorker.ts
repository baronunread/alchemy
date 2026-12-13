import type { Rpc } from "alchemy/Rpc";
import { isYieldableEffectLike } from "alchemy/Util/effect";
import * as Effect from "effect/Effect";
import { makeRpcStub } from "./Rpc.ts";
import { Worker, WorkerEnvironment } from "./Worker.ts";

const isHostWorker = (target: unknown, host: Worker): boolean => {
  if (typeof target !== "function" && (typeof target !== "object" || target === null)) {
    return false;
  }
  if ("FQN" in target) return target.FQN === host.FQN;
  return "LogicalId" in target && target.LogicalId === host.LogicalId;
};

/**
 * Bind another Worker of the team and obtain a typed client of its RPC
 * methods over a service binding: it needs no address or credential, and
 * carries Effect failures and Streams as the methods return them.
 *
 * The Worker being called is an app of the same team. A Worker cannot bind
 * itself, and a binding to a named entrypoint is refused: Sproutboat Cloud
 * serves a Worker's default export only.
 *
 * ### Calling another Worker's methods
 * **Example:** A Worker that exposes a method, and one that calls it
 * ```typescript
 * export class Backend extends Sproutboat.Worker<Backend>()(
 *   "Backend",
 *   { main: import.meta.url },
 *   Effect.gen(function* () {
 *     return { greet: (name: string) => Effect.succeed(`hello ${name}`) };
 *   }),
 * ) {}
 *
 * export default class Front extends Sproutboat.Worker<Front>()(
 *   "Front",
 *   { main: import.meta.url },
 *   Effect.gen(function* () {
 *     const backend = yield* Sproutboat.bindWorker(Backend);
 *     return {
 *       fetch: Effect.gen(function* () {
 *         return HttpServerResponse.text(yield* backend.greet("sam"));
 *       }),
 *     };
 *   }),
 * ) {}
 * ```
 *
 * @binding
 * @product Workers
 * @category Workers & Compute
 */
export const bindWorker = Effect.fn(function* <Shape, Req = never>(
  workerEff: (Worker & Rpc<Shape>) | Effect.Effect<Worker & Rpc<Shape>, never, Req>,
) {
  const self = yield* Worker;
  if (isHostWorker(workerEff, self)) {
    // Yielding its own class here would wait on its own construction, and Sproutboat Cloud refuses a service binding to the
    // app itself.
    return yield* Effect.die(
      new Error(
        `Worker "${self.LogicalId}" binds itself with bindWorker. Sproutboat Cloud refuses a service binding to its own app: call the function directly.`,
      ),
    );
  }
  // Worker classes and regular Effects are both yieldable here.
  const worker = isYieldableEffectLike(workerEff)
    ? yield* workerEff as Effect.Effect<Worker & Rpc<Shape>, never, Req>
    : workerEff;
  yield* self.bind`${worker}`({
    bindings: [{ type: "service", name: worker.LogicalId, service: worker.workerName }],
  });

  // This runs at init, at plan and when an isolate starts. The binding is
  // only in `env` once an event runs, so the stub resolves it per call.
  const stub = WorkerEnvironment.pipe(
    Effect.map((env) => (env as Record<string, unknown>)[worker.LogicalId]),
  );
  return makeRpcStub<Shape>(stub);
});
