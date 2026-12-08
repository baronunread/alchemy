import type * as Docker from "@alchemy.run/docker";
import type * as Sproutd from "@alchemy.run/sproutd";
import * as Workerd from "@alchemy.run/workerd";
import type { Stack } from "alchemy/Stack";
import * as Effect from "effect/Effect";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import Room from "../room.ts";

/** The pools this Worker can be given: a sproutd Container needs its providers and the Stack. */
type Pool = Workerd.PoolLayer<Stack | Workerd.Providers | Sproutd.Providers | Docker.Providers>;

/**
 * The pool the next deploy runs on: the suite has two. It is read when the
 * Worker's declaration is built, so importing this module chooses nothing.
 *
 * Inside a pool, the declaration runs again, and there is no pool to provide:
 * the runtime hosts the Worker itself, and an empty layer leaves it to do so.
 */
let pool: Pool = Layer.empty as unknown as Pool;

/** Deploy the Worker on `next`, from the next declaration onward. */
export const usePool = (next: Pool) => {
  pool = next;
};

/**
 * The rooms example's Worker, on a local Docker pool: the example's `Room`
 * Durable Object (copied to `../room.ts`). The pool is the subject under
 * test, so the Worker's declaration provides it itself — a pool provided to
 * the deploy instead never reaches the Worker.
 */
export default class Api extends Workerd.Worker<Api>()(
  "Api",
  { main: import.meta.url },
  Effect.gen(function* () {
    const rooms = yield* Room;

    return {
      fetch: Effect.gen(function* () {
        const request = yield* HttpServerRequest;
        const url = new URL(request.url, "http://api");
        const [, resource, name] = url.pathname.split("/");
        if (resource !== "rooms" || !name) {
          return HttpServerResponse.text("Not found", { status: 404 });
        }
        const room = rooms.getByName(name);
        if (request.method === "POST") {
          yield* room.post(url.searchParams.get("author") ?? "anonymous", yield* request.text);
        }
        return yield* HttpServerResponse.json(yield* room.history());
      }).pipe(Effect.orDie),
    };
  }).pipe(Effect.provide(Layer.suspend(() => pool))),
) {}
