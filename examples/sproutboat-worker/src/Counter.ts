import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Effect from "effect/Effect";

/** A Durable Object with SQL storage. Its rows outlive every deploy. */
export default class Counter extends Cloudflare.DurableObject<Counter>()(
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
