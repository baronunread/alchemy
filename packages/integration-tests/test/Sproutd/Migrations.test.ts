import { Database } from "bun:sqlite";
import { MigrationFailed } from "@alchemy.run/sproutd";
import { bundleWorker, writeBundle } from "@alchemy.run/sproutd/internal/Bundle";
import {
  collectD1Migrations,
  withD1Migrations,
  type D1Migration,
  type D1Migrations,
} from "@alchemy.run/sproutd/internal/Migrations";
import { expect, layer } from "@alchemy.run/test";
import { DEFAULT_COMPATIBILITY_DATE, type WorkerDescription } from "@alchemy.run/workerd";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Self } from "alchemy/Self";
import { WorkerEnvironment } from "alchemy/Workers/WorkerEnvironment";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

const describe = layer(NodeServices.layer);

type Handler = (
  input: unknown,
  env: unknown,
  context: unknown,
) => readonly [Effect.Effect<unknown, unknown, never>, Context.Context<never>];

interface HandlerRecord {
  readonly [method: string]: Handler | undefined;
}

interface WrappedSelf {
  readonly RuntimeContext: {
    readonly exports: Effect.Effect<Record<string, HandlerRecord | undefined>>;
  };
}

/**
 * An in-memory D1 binding: bun:sqlite behind the Workers API shape. `batch`
 * runs in a real transaction, so a statement that fails rolls the migration
 * back the way D1's batched statements do.
 */
const makeD1 = (db: Database) => {
  let attempts = 0;
  const statement = (sql: string, values: ReadonlyArray<unknown> = []) => ({
    sql,
    values,
    bind: (...next: ReadonlyArray<unknown>) => statement(sql, next),
    run: async () => {
      db.run(sql, ...(values as never[]));
    },
    all: async () => ({
      results: db.query(sql).all(...(values as never[])) as Array<Record<string, unknown>>,
    }),
  });
  return {
    database: {
      prepare: (sql: string) => statement(sql),
      batch: async (statements: ReadonlyArray<{ sql: string; values: ReadonlyArray<unknown> }>) => {
        attempts += 1;
        db.run("BEGIN");
        try {
          for (const each of statements) db.run(each.sql, ...(each.values as never[]));
          db.run("COMMIT");
        } catch (error) {
          try {
            db.run("ROLLBACK");
          } catch {
            // already rolled back
          }
          throw error;
        }
      },
    },
    // How many migration batches were attempted, successful or not.
    attempts: () => attempts,
  };
};

/** A Worker entrypoint that serves fixed handlers, as the generated entry hands one over. */
const fakeEntrypoint = (handlers: HandlerRecord) => ({
  asEffect: () =>
    Effect.succeed({
      RuntimeContext: { exports: Effect.succeed({ default: handlers }) },
    } satisfies WrappedSelf),
});

/** A handler answering `ok`, the shape the runtime's dispatch answers for every event. */
const ok: Handler = () => [Effect.succeed(new Response("ok")), Context.empty()];

/** Build the wrapped entrypoint's self, the way the shared build resolves `meta.entrypoint`. */
const buildSelf = (entrypoint: unknown, migrations: D1Migrations) =>
  Effect.gen(function* () {
    const context = yield* Effect.scoped(Layer.build(withD1Migrations(entrypoint, migrations)));
    return (Context.get as any)(context, Self) as WrappedSelf;
  });

/** Deliver one event to the Worker's wrapped handler, as the bridge does. */
const invoke = (
  self: WrappedSelf,
  method: "fetch" | "scheduled" | "queue",
  env: Record<string, unknown>,
  input: unknown = new Request("http://app/"),
) =>
  Effect.gen(function* () {
    const exported = yield* self.RuntimeContext.exports;
    const handler = exported["default"]?.[method];
    if (handler === undefined) throw new Error(`missing ${method} handler`);
    const [effect] = handler(input, env, {});
    return yield* effect;
  }).pipe(Effect.provideService(WorkerEnvironment, env));

/** The ids the app recorded as applied, in order. */
const appliedIds = (db: Database): string[] =>
  (db.query("SELECT id FROM d1_migrations ORDER BY id").all() as Array<{ id: string }>).map(
    (row) => row.id,
  );

const count = (db: Database, table: string): number =>
  (db.query(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;

const tableExists = (db: Database, table: string): boolean =>
  (
    db
      .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
      .all(table) as Array<{ name: string }>
  ).length === 1;

const migrationsFor = (rows: ReadonlyArray<D1Migration>): D1Migrations => ({ DB: rows });

const workerDescription = (
  bindings: WorkerDescription["bindings"],
  main = "/unused/api.ts",
): WorkerDescription => ({
  id: "Api",
  name: "api",
  port: 20080,
  route: {},
  main,
  external: false,
  deployment: false,
  compatibility: { date: DEFAULT_COMPATIBILITY_DATE, flags: ["nodejs_compat"] },
  bindings,
  secrets: {},
  durableObjects: [],
  sqlMigrations: {},
  crons: [],
  tails: [],
  streamingTails: [],
  outbound: undefined,
  queueConsumers: [],
  workflows: [],
  assets: undefined,
  build: undefined,
});

describe("D1 migrations", (it) => {
  it.effect(
    "applies a migration once across two process starts",
    () =>
      Effect.gen(function* () {
        const db = new Database(":memory:");
        const d1 = makeD1(db);
        const env = { DB: d1.database };
        // A second process gets a fresh migrations record with the same
        // content; the database keeps what the first process applied.
        const first = yield* buildSelf(
          fakeEntrypoint({ fetch: ok }),
          migrationsFor([
            {
              id: "0001_items.sql",
              sql: `CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT);
INSERT INTO items (id, name) VALUES (1, 'a');`,
            },
          ]),
        );
        const answered = yield* invoke(first, "fetch", env);
        expect((answered as Response).status).toBe(200);
        expect(count(db, "items")).toBe(1);
        expect(appliedIds(db)).toEqual(["0001_items.sql"]);

        const second = yield* buildSelf(
          fakeEntrypoint({ fetch: ok }),
          migrationsFor([
            {
              id: "0001_items.sql",
              sql: `CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT);
INSERT INTO items (id, name) VALUES (1, 'a');`,
            },
          ]),
        );
        const again = yield* invoke(second, "fetch", env);
        expect((again as Response).status).toBe(200);
        // Re-running the batch would fail on the primary key; one row proves
        // the second start skipped it.
        expect(count(db, "items")).toBe(1);
        expect(d1.attempts()).toBe(1);
      }),
    { tags: ["unit", "local"], timeout: 30_000 },
  );

  it.effect(
    "applies a migration added on redeploy",
    () =>
      Effect.gen(function* () {
        const db = new Database(":memory:");
        const d1 = makeD1(db);
        const env = { DB: d1.database };
        const items: D1Migration = {
          id: "0001_items.sql",
          sql: "CREATE TABLE items (id INTEGER PRIMARY KEY);",
        };
        const posts: D1Migration = {
          id: "0002_posts.sql",
          sql: "CREATE TABLE posts (id INTEGER PRIMARY KEY);",
        };
        const first = yield* buildSelf(fakeEntrypoint({ fetch: ok }), migrationsFor([items]));
        yield* invoke(first, "fetch", env);
        expect(tableExists(db, "posts")).toBe(false);

        const second = yield* buildSelf(
          fakeEntrypoint({ fetch: ok }),
          migrationsFor([items, posts]),
        );
        yield* invoke(second, "fetch", env);
        expect(tableExists(db, "posts")).toBe(true);
        expect(appliedIds(db)).toEqual(["0001_items.sql", "0002_posts.sql"]);
        expect(d1.attempts()).toBe(2);
      }),
    { tags: ["unit", "local"], timeout: 30_000 },
  );

  it.effect(
    "applies two concurrent first requests once",
    () =>
      Effect.gen(function* () {
        const db = new Database(":memory:");
        const d1 = makeD1(db);
        const env = { DB: d1.database };
        const self = yield* buildSelf(
          fakeEntrypoint({ fetch: ok }),
          migrationsFor([
            {
              id: "0001_items.sql",
              sql: "CREATE TABLE items (id INTEGER PRIMARY KEY);INSERT INTO items (id) VALUES (1);",
            },
          ]),
        );
        const [first, second] = yield* Effect.all(
          [invoke(self, "fetch", env), invoke(self, "fetch", env)],
          { concurrency: 2 },
        );
        expect((first as Response).status).toBe(200);
        expect((second as Response).status).toBe(200);
        expect(count(db, "items")).toBe(1);
        expect(d1.attempts()).toBe(1);
      }),
    { tags: ["unit", "local"], timeout: 30_000 },
  );

  it.effect(
    "answers a failed migration with a 500 that names it, then applies it on retry",
    () =>
      Effect.gen(function* () {
        const db = new Database(":memory:");
        const d1 = makeD1(db);
        const env = { DB: d1.database };
        const self = yield* buildSelf(
          fakeEntrypoint({ fetch: ok }),
          migrationsFor([
            {
              id: "0001_guard.sql",
              sql: "CREATE TABLE marker (id INTEGER);INSERT INTO guard (id) VALUES (1);",
            },
          ]),
        );

        const failed = yield* invoke(self, "fetch", env);
        expect((failed as Response).status).toBe(500);
        const body = yield* Effect.promise(() => (failed as Response).text());
        expect(body).toContain("0001_guard.sql");
        expect(body).toContain("no such table");
        // The batch rolled back: neither the migration's table nor its row.
        expect(tableExists(db, "marker")).toBe(false);
        expect(appliedIds(db)).toEqual([]);

        // The cause is fixed and the next request retries the same migration.
        db.run("CREATE TABLE guard (id INTEGER)");
        const retried = yield* invoke(self, "fetch", env);
        expect((retried as Response).status).toBe(200);
        expect(tableExists(db, "marker")).toBe(true);
        expect(appliedIds(db)).toEqual(["0001_guard.sql"]);
      }),
    { tags: ["unit", "local"], timeout: 30_000 },
  );

  it.effect(
    "fails a scheduled event with the typed migration error",
    () =>
      Effect.gen(function* () {
        const db = new Database(":memory:");
        const d1 = makeD1(db);
        const env = { DB: d1.database };
        const self = yield* buildSelf(
          fakeEntrypoint({ scheduled: ok }),
          migrationsFor([{ id: "0001_bad.sql", sql: "THIS IS NOT SQL" }]),
        );
        const exit = yield* invoke(self, "scheduled", env, { cron: "* * * * *" }).pipe(Effect.exit);
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const failure = Cause.squash(exit.cause) as { _tag?: string; message?: string };
          expect(failure._tag).toBe("Sproutd.MigrationFailed");
          expect(failure.message).toContain("0001_bad.sql");
        }
      }),
    { tags: ["unit", "local"], timeout: 30_000 },
  );

  it.effect(
    "leaves a Worker with no migrations untouched",
    () =>
      Effect.gen(function* () {
        const db = new Database(":memory:");
        const d1 = makeD1(db);
        const env = { DB: d1.database };
        const self = yield* buildSelf(fakeEntrypoint({ fetch: ok }), {});
        const answered = yield* invoke(self, "fetch", env);
        expect((answered as Response).status).toBe(200);
        expect(tableExists(db, "d1_migrations")).toBe(false);
        expect(d1.attempts()).toBe(0);
      }),
    { tags: ["unit", "local"], timeout: 30_000 },
  );

  it.effect(
    "collects each D1 binding's migrations by binding name, in order",
    () =>
      Effect.gen(function* () {
        const byDir: Record<string, ReadonlyArray<D1Migration>> = {
          "/app/migrations": [
            { id: "0001_items.sql", sql: "CREATE TABLE items (id INTEGER);" },
            { id: "0002_posts.sql", sql: "CREATE TABLE posts (id INTEGER);" },
          ],
          "/other/migrations": [
            { id: "0001_schema.sql", sql: "CREATE TABLE schema (id INTEGER);" },
          ],
        };
        const read = (dir: string) => Effect.succeed(byDir[dir] ?? []);
        const collected = yield* collectD1Migrations(
          workerDescription([
            { type: "d1", name: "DB", database: "app", migrations: { dir: "/app/migrations" } },
            { type: "kv_namespace", name: "KV", namespace: "kv" },
            {
              type: "d1",
              name: "OTHER",
              database: "other",
              migrations: { dir: "/other/migrations" },
            },
            { type: "d1", name: "NO_MIGRATIONS", database: "plain" },
          ]),
          read,
        );
        expect(collected).toEqual({
          DB: byDir["/app/migrations"],
          OTHER: byDir["/other/migrations"],
        });
      }),
    { tags: ["unit", "local"], timeout: 30_000 },
  );

  it.effect(
    "surfaces a migration directory that cannot be read",
    () =>
      Effect.gen(function* () {
        const failure = new MigrationFailed({
          binding: "DB",
          migration: "",
          message: "denied",
        });
        const exit = yield* collectD1Migrations(
          workerDescription([
            { type: "d1", name: "DB", database: "app", migrations: { dir: "/missing" } },
          ]),
          () => Effect.fail(failure),
        ).pipe(Effect.exit);
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const failure = Cause.squash(exit.cause) as { _tag?: string; message?: string };
          expect(failure._tag).toBe("Sproutd.MigrationFailed");
          expect(failure.message).toContain("denied");
        }
      }),
    { tags: ["unit", "local"], timeout: 30_000 },
  );

  it.effect(
    "bakes withD1Migrations and the SQL into the generated entry",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const main = path.resolve(
          import.meta.dirname,
          "../../../../examples/sproutd-rooms/src/api.ts",
        );
        const dir = yield* fs.makeTempDirectory({ prefix: "sproutd-d1-bundle-" });
        try {
          const migrations = migrationsFor([
            { id: "0001_items.sql", sql: "CREATE TABLE items (id INTEGER PRIMARY KEY);" },
          ]);
          const bundle = yield* bundleWorker(
            workerDescription(
              [{ type: "d1", name: "DB", database: "app", migrations: { dir: "./migrations" } }],
              main,
            ),
            { name: "Rooms", stage: "test" },
            migrations,
          );
          expect(bundle).toBeDefined();
          const written = yield* writeBundle(bundle!, dir);
          // The entry may be minified and split into chunks; the file that
          // carries the generated call is the one with the baked migration.
          let entry: string | undefined;
          for (const file of written) {
            if (!/\.m?js$/.test(file)) continue;
            const text = yield* fs.readFileString(path.join(dir, file));
            if (text.includes("0001_items.sql")) {
              entry = text;
              break;
            }
          }
          expect(entry).toBeDefined();
          expect(entry).toContain("d1_migrations");
          expect(entry).toContain("CREATE TABLE items");
        } finally {
          yield* fs.remove(dir, { recursive: true, force: true });
        }
      }),
    { tags: ["unit", "local"], timeout: 120_000 },
  );
});
