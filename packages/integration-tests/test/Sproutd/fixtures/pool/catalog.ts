import * as Workerd from "@alchemy.run/workerd";
import * as Effect from "effect/Effect";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import { Box } from "./box.ts";

/**
 * The catalog's database. Its migrations are `migrations-v1` (one table), or
 * `migrations-v2` (a second one added) when the suite redeploys with
 * `SPROUTD_POOL_MIGRATIONS=v2`. The path is relative to where the deploy runs.
 */
export const CatalogDb = Workerd.D1.Database("CatalogDb", {
  migrations: `test/Sproutd/fixtures/pool/migrations-${process.env.SPROUTD_POOL_MIGRATIONS ?? "v1"}`,
});

/**
 * An Effect Worker that binds the database and reports its tables, the
 * migrations the app applied and its rows: a sproutd app's D1 is private to
 * it, so the Worker is the way in.
 */
export default class Catalog extends Workerd.Worker<Catalog>()(
  "Catalog",
  { main: import.meta.url },
  Effect.gen(function* () {
    const db = yield* Workerd.D1.QueryDatabase(yield* CatalogDb);
    const column = (sql: string) =>
      db
        .prepare(sql)
        .all<{ value: string }>()
        .pipe(Effect.map((result) => result.results.map((row) => row.value)));

    return {
      fetch: Effect.gen(function* () {
        const request = yield* HttpServerRequest;
        const url = new URL(request.url, "http://catalog");
        switch (url.pathname) {
          case "/tables":
            return yield* HttpServerResponse.json(
              yield* column(
                "SELECT name AS value FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite%' AND name NOT LIKE '\\_%' ESCAPE '\\' ORDER BY name",
              ),
            );
          case "/history":
            return yield* HttpServerResponse.json(
              yield* column("SELECT id AS value FROM d1_migrations ORDER BY id"),
            );
          case "/add":
            yield* db.prepare("INSERT INTO items (name) VALUES (?)").bind("first").run();
            return HttpServerResponse.text("added");
          case "/items": {
            const row = yield* db.prepare("SELECT count(*) AS n FROM items").first<{ n: number }>();
            return yield* HttpServerResponse.json({ items: row?.n ?? 0 });
          }
          default:
            return HttpServerResponse.text("ok");
        }
      }).pipe(
        Effect.catch((error) =>
          HttpServerResponse.json({ error: String(error) }, { status: 500 }).pipe(Effect.orDie),
        ),
      ),
    };
  }).pipe(Effect.provide(Layer.mergeAll(Box, Workerd.D1.QueryDatabaseBinding))),
) {}
