import * as Workerd from "@alchemy.run/workerd";
import * as Effect from "effect/Effect";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import Room from "../../../../../../examples/sproutd-rooms/src/room.ts";
import { Box } from "./box.ts";

/**
 * The rooms example's Worker, unchanged but for its pool: the example's
 * `Room` Durable Object, on the fixture's SSH box instead of a Hetzner Server.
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
  }).pipe(Effect.provide(Box)),
) {}
