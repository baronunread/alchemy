import {
  migrationsInputOf,
  type MigrationAttributes,
  type MigrationsInput,
} from "@alchemy.run/sql/Migrations";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { storeRemovedWarning } from "../internal/Leftover.ts";
import { resolveName } from "../internal/Named.ts";
import type { Providers } from "../Providers.ts";

export interface DatabaseProps {
  /**
   * SQL migrations to apply: a directory of `.sql` files (flat, drizzle-kit
   * or Prisma layouts), `{ dir, table }`, or a `Drizzle.Schema`.
   *
   * `alchemy dev` applies them to the database of the engine, and keeps their
   * history in the database's `__alchemy_migrations` table. Sproutboat Cloud
   * has no migration step yet: deploying a Worker that binds a database with
   * `migrations` is refused with a message, instead of leaving the database
   * empty.
   */
  migrations?: MigrationsInput;
}

export interface Database extends Resource<
  "Sproutboat.D1.Database",
  DatabaseProps,
  {
    /** The database's name, from the stack, stage and logical id. */
    databaseName: string;
    /** The migrations the database declared. */
    migrations: { dir: string; table?: string | undefined } | undefined;
  } & MigrationAttributes,
  never,
  Providers
> {}

/**
 * A D1-compatible SQLite database on Sproutboat Cloud: a database a Worker
 * queries through a binding.
 *
 * A database is a binding. Sproutboat stores data per app, as a SQLite file
 * named after the binding, and sharing a store between apps is not supported
 * yet. So the resource creates nothing on its own: the database exists once a
 * Worker that binds it is deployed, and two Workers that bind the same database
 * get two separate databases. Bind a database from one Worker.
 *
 * A destroy deletes the app, not this data, and there is no API to delete it yet. It stays under
 * the app's name and the binding's name and counts toward the team's storage limit. A Worker
 * with a fixed `name` reads it again when deployed again; one with a generated name starts
 * empty. Renaming the binding, or the Worker's `name`, starts empty too.
 *
 * The capability (`QueryDatabase`) and its client are those of
 * `Cloudflare.D1`.
 *
 * ### Creating a database
 * **Example:** An application database
 * ```typescript
 * export const App = Sproutboat.D1.Database("App");
 * ```
 *
 * ### Querying
 * **Example:** Prepared statements through the binding
 * ```typescript
 * export default class Api extends Sproutboat.Worker<Api>()(
 *   "Api",
 *   { main: import.meta.url },
 *   Effect.gen(function* () {
 *     const db = yield* Sproutboat.D1.QueryDatabase(App);
 *     return {
 *       fetch: Effect.gen(function* () {
 *         const row = yield* db.prepare("SELECT count(*) AS n FROM users").first<{ n: number }>();
 *         return HttpServerResponse.text(String(row?.n ?? 0));
 *       }),
 *     };
 *   }).pipe(Effect.provide(Sproutboat.D1.QueryDatabaseBinding)),
 * ) {}
 * ```
 *
 * ### Migrations
 * **Example:** Applying a directory of SQL files in `alchemy dev`
 * ```typescript
 * export const App = Sproutboat.D1.Database("App", { migrations: "./migrations" });
 * ```
 *
 * @resource
 * @product D1
 * @category Storage & Databases
 */
export const Database = Resource<Database>("Sproutboat.D1.Database");

export const DatabaseProvider = () =>
  Provider.succeed(Database, {
    stables: ["databaseName"],
    reconcile: ({ id, news, output }) =>
      resolveName({ id, given: undefined, current: output?.databaseName }).pipe(
        Effect.map((databaseName) => {
          const migrations = migrationsInputOf(news);
          return {
            databaseName,
            migrations:
              migrations === undefined
                ? undefined
                : { dir: migrations.dir, table: migrations.table },
            migrationsDir: migrations?.dir,
            migrationsTable: migrations?.table,
            migrationsHashes: {},
          };
        }),
      ),
    delete: ({ id }) => storeRemovedWarning("D1 Database", id),
  });
