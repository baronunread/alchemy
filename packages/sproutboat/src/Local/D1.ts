import {
  makeD1MigrationExecutor,
  type D1QueryResult,
} from "@alchemy.run/cloudflare/D1/ApplyMigrations";
import {
  diffMigrations,
  migrationsAttrs,
  migrationsInputOf,
  runMigrations,
  stampedOf,
} from "@alchemy.run/sql/Migrations";
import { splitSqliteStatements } from "@alchemy.run/sql/SqlFile";
import { isResolved } from "alchemy/Diff";
import * as RpcProvider from "alchemy/Local/RpcProvider";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { Database } from "../D1/Database.ts";
import { resolveName } from "../internal/Named.ts";
import { localDatabaseId } from "../Metadata.ts";
import { SproutboatDevEngine } from "./Engine.ts";
import { LOCAL_PROVIDERS_URL } from "./Url.ts";

export class LocalD1QueryError extends Data.TaggedError("SproutboatLocalD1QueryError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

// The slice of `bun:sqlite` used here, so the provider type-checks without Bun's types on the import path.
interface SqliteDatabase {
  exec(sql: string): void;
  query(sql: string): { all(): unknown[] };
  close(): void;
}

/**
 * Run `sql` (one or more statements) on a SQLite file and answer in the shape of the D1 HTTP API, one envelope per statement.
 * More than one statement runs in a transaction, so a failed migration leaves nothing half applied.
 */
const runSql = (db: SqliteDatabase, sql: string): D1QueryResult => {
  const statements = splitSqliteStatements(sql);
  const transactional = statements.length > 1;
  if (transactional) db.exec("BEGIN");
  try {
    const result = statements.map((statement) => ({
      results: db.query(statement).all(),
      success: true,
      meta: {},
    }));
    if (transactional) db.exec("COMMIT");
    return { result };
  } catch (error) {
    if (transactional) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // The transaction already ended with the error.
      }
    }
    throw error;
  }
};

const hasEntries = (record: Record<string, string> | undefined) =>
  record !== undefined && Object.keys(record).length > 0;

/**
 * The local `Sproutboat.D1.Database` under `alchemy dev` on Sproutboat's engine. A database without migrations is the Worker's
 * own file, which the engine creates on first use, as Sproutboat Cloud does, and the resource creates nothing. A database with
 * `migrations` is pinned to a file the provider migrates first (`resources/dev:<name>.sqlite` under the engine's state
 * directory), so its tables exist before a Worker reads it. No workerd: the migrations run on `bun:sqlite` in the sidecar,
 * through the same executor-agnostic flow (`@alchemy.run/sql/Migrations`) every database provider uses.
 */
export const DatabaseProviderLocal = () =>
  RpcProvider.effect(
    Database,
    LOCAL_PROVIDERS_URL,
    Effect.gen(function* () {
      const dev = yield* SproutboatDevEngine;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;

      /** Open the database file named `databaseName` for the duration of `use`, creating it (and its directory) when missing. */
      const withDatabase = <A, E, R>(
        databaseName: string,
        use: (db: SqliteDatabase) => Effect.Effect<A, E, R>,
      ) =>
        Effect.acquireUseRelease(
          Effect.gen(function* () {
            const library = yield* dev.library;
            const file = library.resourceFile(yield* dev.stateDir, localDatabaseId(databaseName));
            yield* fs.makeDirectory(path.dirname(file), { recursive: true }).pipe(Effect.orDie);
            const { Database: Sqlite } = yield* Effect.promise(() => import("bun:sqlite"));
            const db = new Sqlite(file, { create: true }) as unknown as SqliteDatabase;
            // As the broker opens it: a Worker may be reading the file while a deploy migrates it.
            db.exec("PRAGMA journal_mode = WAL");
            db.exec("PRAGMA busy_timeout = 5000");
            return db;
          }),
          use,
          (db) => Effect.sync(() => db.close()),
        );

      const executor = (db: SqliteDatabase) => (sql: string) =>
        Effect.try({
          try: () => runSql(db, sql),
          catch: (cause) => new LocalD1QueryError({ message: (cause as Error).message, cause }),
        });

      // Resource state can outlive the engine's files (a deleted `.alchemy`), so recorded hashes do not prove the data is there.
      const lostLocalData = (output: Database["Attributes"] | undefined) =>
        output !== undefined && hasEntries(output.migrationsHashes)
          ? withDatabase(output.databaseName, (db) =>
              Effect.sync(() => {
                const rows = db
                  .query(
                    "SELECT count(*) AS n FROM sqlite_schema WHERE type = 'table' AND substr(name, 1, 4) <> '_cf_' AND substr(name, 1, 7) <> 'sqlite_'",
                  )
                  .all() as Array<{ n: number }>;
                return (rows[0]?.n ?? 0) === 0;
              }),
            )
          : Effect.succeed(false);

      return {
        stables: ["databaseName"],
        diff: Effect.fn(function* ({ news = {}, output }) {
          if (!output) return { action: "update" } as const;
          if (!isResolved(news)) return undefined;
          if (yield* lostLocalData(output)) return { action: "update" } as const;
          if (yield* diffMigrations({ news, output })) return { action: "update" } as const;
        }),
        read: Effect.fn(function* ({ output }) {
          // Purely virtual: the persisted state row is the source of truth.
          return output ?? undefined;
        }),
        reconcile: Effect.fn(function* ({ id, news = {}, output }) {
          const databaseName = yield* resolveName({
            id,
            given: undefined,
            current: output?.databaseName,
          });
          const migrationsInput = migrationsInputOf(news);
          const migrations = migrationsInput
            ? yield* runMigrations({
                input: migrationsInput,
                stamped: stampedOf(output),
                withExecutor: (apply) =>
                  withDatabase(databaseName, (db) => apply(makeD1MigrationExecutor(executor(db)))),
              })
            : undefined;
          return {
            databaseName,
            migrations:
              migrationsInput === undefined
                ? undefined
                : { dir: migrationsInput.dir, table: migrationsInput.table },
            ...migrationsAttrs({ input: migrationsInput, run: migrations, output }),
          };
        }),
        delete: Effect.fn(function* () {
          // The data is the engine's file, keyed by the database's name; dropping the state row is enough, and the file is
          // reclaimed with `.alchemy`.
        }),
      };
    }),
  );
