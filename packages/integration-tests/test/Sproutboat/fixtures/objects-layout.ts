import * as Sproutboat from "@alchemy.run/sproutboat";
import type { RuntimeContext } from "alchemy";
import * as Effect from "effect/Effect";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

/** The class tag of a Durable Object, imported by the Worker that lists it. */
export class Counter extends Sproutboat.DurableObject<
  Counter,
  { hit: () => Effect.Effect<number, never, RuntimeContext> }
>()("Counter") {}

export const CounterLive = Counter.make(
  Effect.gen(function* () {
    const state = yield* Sproutboat.DurableObjectState;
    return Effect.succeed({
      hit: () =>
        Effect.gen(function* () {
          const n = ((yield* state.storage.get<number>("n")) ?? 0) + 1;
          yield* state.storage.put("n", n);
          return n;
        }).pipe(Effect.orDie),
    });
  }),
);

/** The layout of Alchemy PR 4198: the Worker lists the Durable Objects it hosts beside its id. */
export class ObjectsApi extends Sproutboat.Worker<ObjectsApi>()("ObjectsApi", {
  objects: [Counter],
}) {}

export default ObjectsApi.make(
  { main: import.meta.url },
  Effect.gen(function* () {
    const counters = yield* Counter;
    return {
      fetch: Effect.gen(function* () {
        const request = yield* HttpServerRequest;
        const { pathname } = new URL(request.url, "https://worker");
        if (pathname === "/hit") {
          const n = yield* counters.getByName("main").hit();
          return yield* HttpServerResponse.json({ n });
        }
        return HttpServerResponse.empty({ status: 404 });
      }).pipe(Effect.scoped, Effect.orDie),
    };
  }).pipe(Effect.provide(CounterLive)),
);
