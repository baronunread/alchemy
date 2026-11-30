import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Effect from "effect/Effect";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

/** A Durable Object with SQL storage: every `hit` is a row, and the count outlives deploys. */
export class Counter extends Cloudflare.DurableObject<Counter>()(
  "Counter",
  Effect.gen(function* () {
    const state = yield* Cloudflare.DurableObjectState;
    return Effect.gen(function* () {
      yield* state.storage.sql.exec(
        "CREATE TABLE IF NOT EXISTS hits (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL)",
      );
      return {
        hit: () =>
          Effect.gen(function* () {
            yield* state.storage.sql.exec("INSERT INTO hits (at) VALUES (?)", Date.now());
            const cursor = yield* state.storage.sql.exec<{ n: number }>(
              "SELECT count(*) AS n FROM hits",
            );
            const rows = yield* cursor.toArray();
            return rows[0]!.n;
          }),
      };
    });
  }),
) {}

export default class CounterApi extends Cloudflare.Worker<CounterApi>()(
  "CounterApi",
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
  }),
) {}
