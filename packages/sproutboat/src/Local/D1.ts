import {
  makeD1MigrationExecutor,
  type D1QueryResult,
} from "@alchemy.run/cloudflare/D1/ApplyMigrations";
import { Database, type Jurisdiction } from "@alchemy.run/cloudflare/D1/Database";
import { localAccountId } from "@alchemy.run/cloudflare/LocalAccount";
import { generateLocalId } from "@alchemy.run/cloudflare/LocalRuntime";
import {
  diffMigrations,
  migrationsAttrs,
  migrationsInputOf,
  runMigrations,
  stampedOf,
} from "@alchemy.run/sql/Migrations";
import { applySqlImports, hashImports, splitSqliteStatements } from "@alchemy.run/sql/SqlFile";
import { isResolved } from "alchemy/Diff";
import * as RpcProvider from "alchemy/Local/RpcProvider";
import { createPhysicalName } from "alchemy/PhysicalName";
import { recordsEqual } from "alchemy/Util/equal";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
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

const rootDir = Effect.sync(() => process.cwd());

const hasEntries = (record: Record<string, string> | undefined) =>
  record !== undefined && Object.keys(record).length > 0;

const createDatabaseName = (id: string, name: string | undefined) =>
  Effect.gen(function* () {
    return name ?? (yield* createPhysicalName({ id }));
  });

/**
 * The local `Cloudflare.D1.Database` under `alchemy dev` on Sproutboat's engine. The database is a `dev:` id; its data is the
 * SQLite file the engine's broker opens for that id (`resources/<id>.sqlite` under the engine's state directory), so the
 * migrations and import files a deploy applies are in the file before a Worker reads it. No workerd: the migrations run on
 * `bun:sqlite` in the sidecar, through the same executor-agnostic flow (`@alchemy.run/sql/Migrations`) the live provider uses.
 */
export const DatabaseProviderLocal = () =>
  RpcProvider.effect(
    Database,
    LOCAL_PROVIDERS_URL,
    Effect.gen(function* () {
      const dev = yield* SproutboatDevEngine;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;

      /** Open the database file of `databaseId` for the duration of `use`, creating it (and its directory) when missing. */
      const withDatabase = <A, E, R>(
        databaseId: string,
        use: (db: SqliteDatabase) => Effect.Effect<A, E, R>,
      ) =>
        Effect.acquireUseRelease(
          Effect.gen(function* () {
            const library = yield* dev.library;
            const file = library.resourceFile(yield* dev.stateDir, databaseId);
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
        output?.databaseId &&
        (hasEntries(output.migrationsHashes) || hasEntries(output.importHashes))
          ? withDatabase(output.databaseId, (db) =>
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
        stables: ["accountId"],
        diff: Effect.fn(function* ({ news = {}, output }) {
          const accountId = yield* localAccountId;
          if (!output?.databaseId) return { action: "update" } as const;
          if (!isResolved(news)) return undefined;
          if (output.accountId !== accountId) return { action: "replace" } as const;
          if (yield* lostLocalData(output)) return { action: "update" } as const;
          if (yield* diffMigrations({ news, output })) return { action: "update" } as const;
          if (news.importFiles?.length) {
            const newHashes = yield* hashImports(news.importFiles, yield* rootDir);
            if (!recordsEqual(newHashes, output.importHashes ?? {}))
              return { action: "update" } as const;
          }
        }),
        read: Effect.fn(function* ({ output }) {
          // Purely virtual: the persisted state row is the source of truth.
          return output ?? undefined;
        }),
        reconcile: Effect.fn(function* ({ id, news = {}, output }) {
          const accountId = yield* localAccountId;
          const databaseId = output?.databaseId ?? generateLocalId();
          const dataLost = hasEntries(output?.importHashes) && (yield* lostLocalData(output));

          const migrationsInput = migrationsInputOf(news);
          const migrations = migrationsInput
            ? yield* runMigrations({
                input: migrationsInput,
                stamped: stampedOf(output),
                withExecutor: (apply) =>
                  withDatabase(databaseId, (db) => apply(makeD1MigrationExecutor(executor(db)))),
              })
            : undefined;

          const importHashes = yield* applySqlImports({
            importFiles: news.importFiles,
            rootDir: yield* rootDir,
            previous: dataLost ? undefined : output?.importHashes,
            apply: (file) =>
              withDatabase(databaseId, (db) =>
                Effect.try({
                  try: () => {
                    for (const statement of splitSqliteStatements(file.sql))
                      db.query(statement).all();
                  },
                  catch: (cause) =>
                    new LocalD1QueryError({ message: (cause as Error).message, cause }),
                }),
              ).pipe(Effect.asVoid),
          });

          return {
            databaseId,
            databaseName: yield* createDatabaseName(id, news.name),
            jurisdiction: (news.jurisdiction ?? "default") as Jurisdiction,
            readReplication: news.readReplication,
            accountId: output?.accountId ?? accountId,
            ...migrationsAttrs({ input: migrationsInput, run: migrations, output }),
            importHashes,
          };
        }),
        delete: Effect.fn(function* () {
          // The data is the engine's file, keyed by the dev id; dropping the state row is enough, and the file is
          // reclaimed with `.alchemy`.
        }),
      };
    }),
  );
