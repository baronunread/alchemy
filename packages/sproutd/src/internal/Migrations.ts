/**
 * D1 migrations for the sproutd pool. A workerd pool applies them through its
 * admin Worker; sproutd has none, and each app's D1 is private to it, so the
 * pool bakes the migrations into the Worker's bundle and the app applies them
 * once, before its first request uses the database.
 *
 * This module is imported by the generated entry through
 * `@alchemy.run/sproutd/Bridge`, so it must stay free of resource providers
 * and pool code: only Effect, the Worker runtime (its self layer, environment
 * and exports) and the typed errors are reachable from here.
 *
 * @internal
 */
import type { WorkerDescription } from "@alchemy.run/workerd";
import { makeEntrypointLayer } from "alchemy/Runtime";
import { Self } from "alchemy/Self";
import { asEffect } from "alchemy/Util/types";
import { WorkerEnvironment } from "alchemy/Workers/WorkerEnvironment";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { MigrationFailed } from "./Errors.ts";

/** One migration: its id, which orders it, and the SQL it runs. */
export interface D1Migration {
  /** The migration's id: its file name, such as `0001_items.sql`. */
  readonly id: string;
  /** The SQL the migration runs. */
  readonly sql: string;
}

/** The migrations of a Worker's D1 databases, in order, by the binding's name. */
export type D1Migrations = Readonly<Record<string, ReadonlyArray<D1Migration>>>;

/** The table an app keeps the ids of the migrations it applied in. */
const MIGRATIONS_TABLE = "d1_migrations";

/** A D1 binding, as the Workers API exposes it in `env`. */
interface D1Binding {
  /** Create the migrations table, read what was applied, apply one migration. */
  prepare(sql: string): D1PreparedStatement;
  /** Run a migration's statements and its history row as one transaction. */
  batch(statements: ReadonlyArray<D1PreparedStatement>): Promise<unknown>;
}

/** A prepared D1 statement: bound values, then run or read. */
interface D1PreparedStatement {
  /** Bind a statement's parameters, answering the statement to run. */
  bind(...values: ReadonlyArray<unknown>): D1PreparedStatement;
  /** Run the statement without reading rows. */
  run(): Promise<unknown>;
  /** Run the statement and read its rows. */
  all<T = Record<string, unknown>>(): Promise<{ readonly results: ReadonlyArray<T> }>;
}

/**
 * The one promise per set of migrations that applies them, so concurrent
 * first requests share it. A failure drops it, so the next request retries.
 * Keyed by the migrations record because that record is the bundle's own
 * value, created once per process when the generated entry runs.
 */
const running = new WeakMap<D1Migrations, Promise<void>>();

/** The entrypoint's self, as the shared build provides it: the Worker resource with its runtime context. */
const selfTag = Self as unknown as Context.Service<
  never,
  { readonly RuntimeContext: RuntimeContextLike }
>;

/** The slice of the Worker runtime context D1 migrations wrap. */
interface RuntimeContextLike {
  /** The Worker's exports, resolved lazily once its init has run. */
  readonly exports?: Effect.Effect<Record<string, unknown>>;
}

/**
 * Wraps a Worker entrypoint so its D1 migrations run once, on the first
 * `fetch`, `scheduled` or `queue` of the process: for each D1 binding it
 * creates `d1_migrations` if missing and applies each migration that is not
 * recorded, in order, one atomic batch per migration.
 *
 * Same shape as `withSqlMigrations`, which the workerd pool uses for Durable
 * Object SQL: it takes the Worker's entrypoint (or the Layer an earlier
 * wrapper answered) and answers a Layer the generated entry puts in
 * `meta.entrypoint`. A failed migration answers a `fetch` with a 500 that
 * names it, and fails `scheduled` and `queue` so the platform retries; the
 * next event tries the migration again.
 */
export const withD1Migrations = (entrypoint: unknown, migrations: D1Migrations): Layer.Layer<any> =>
  Layer.flatMap(
    makeEntrypointLayer(selfTag, entrypoint),
    // Keep every service the entrypoint layer provides (the Durable Object SQL
    // migrations runtime among them) and replace only the entrypoint's self.
    (context) =>
      Layer.succeedContext(
        Context.add(context, selfTag, wrapSelf(Context.get(context, selfTag), migrations)),
      ),
  );

/**
 * Read the migration files the Worker's D1 databases declared. `readDir`
 * lists one directory's migrations in order.
 */
export const collectD1Migrations = (
  worker: WorkerDescription,
  readDir: (dir: string) => Effect.Effect<ReadonlyArray<D1Migration>, MigrationFailed>,
): Effect.Effect<D1Migrations, MigrationFailed> =>
  Effect.gen(function* () {
    const migrations: Record<string, ReadonlyArray<D1Migration>> = {};
    for (const binding of worker.bindings) {
      if (binding.type !== "d1" || binding.migrations === undefined) continue;
      migrations[binding.name] = yield* readDir(binding.migrations.dir);
    }
    return migrations;
  });

/** The handlers a Worker serves requests, crons and queue messages through. */
const MIGRATED_HANDLERS = ["fetch", "scheduled", "queue"] as const;

/** Replace the D1-migrated handlers of a Worker's default export through its runtime context. */
const wrapSelf = <Entrypoint>(self: Entrypoint, migrations: D1Migrations): Entrypoint => {
  if (self === null || typeof self !== "object") return self;
  const runtimeContext = (self as { RuntimeContext?: RuntimeContextLike }).RuntimeContext;
  const exported = runtimeContext?.exports;
  if (runtimeContext === undefined || exported === undefined) return self;
  const context = Object.create(
    Object.getPrototypeOf(runtimeContext),
    Object.getOwnPropertyDescriptors(runtimeContext),
  ) as Record<string, unknown>;
  context.exports = exported.pipe(
    Effect.map((record) => {
      const handlers = record["default"];
      if (handlers === null || typeof handlers !== "object") return record;
      return { ...record, default: wrapHandlers(handlers as Record<string, unknown>, migrations) };
    }),
  );
  const wrapped = Object.create(
    Object.getPrototypeOf(self),
    Object.getOwnPropertyDescriptors(self),
  );
  wrapped.RuntimeContext = context;
  return wrapped;
};

/** Wrap the handlers of a Worker's default export, keeping the runtime's `[effect, context]` contract. */
const wrapHandlers = (
  handlers: Record<string, unknown>,
  migrations: D1Migrations,
): Record<string, unknown> => {
  const wrapped: Record<string, unknown> = { ...handlers };
  for (const method of MIGRATED_HANDLERS) {
    const handler = handlers[method];
    if (typeof handler !== "function") continue;
    wrapped[method] = (...args: ReadonlyArray<unknown>) => {
      // The runtime's exported handlers answer `[effect, services]`; anything
      // else is not a handler this wrapper knows how to run migrations before.
      const result: unknown = handler(...args);
      if (!Array.isArray(result) || result.length !== 2) return result;
      const [effect, context] = result as [unknown, unknown];
      const migrated = migrateOnce(migrations);
      const guarded =
        method === "fetch"
          ? Effect.flatMap(
              migrated.pipe(
                Effect.catch((error) => Effect.map(Effect.void, () => migrationResponse(error))),
              ),
              (failure) => (failure === undefined ? asEffect(effect) : Effect.succeed(failure)),
            )
          : Effect.flatMap(migrated, () => asEffect(effect));
      return [guarded, context];
    };
  }
  return wrapped;
};

/** Apply the migrations once for this process; later events reuse the promise. */
const migrateOnce = (
  migrations: D1Migrations,
): Effect.Effect<void, MigrationFailed, WorkerEnvironment> =>
  Object.keys(migrations).length === 0
    ? Effect.void
    : Effect.gen(function* () {
        const env = yield* WorkerEnvironment;
        yield* Effect.tryPromise({
          try: () => ensureMigrations(env, migrations),
          catch: (cause) => cause as MigrationFailed,
        });
      });

const ensureMigrations = (
  env: Record<string, unknown>,
  migrations: D1Migrations,
): Promise<void> => {
  const existing = running.get(migrations);
  if (existing !== undefined) return existing;
  const promise = applyMigrations(env, migrations).catch((error: unknown) => {
    // A failed migration is retried by the next event.
    if (running.get(migrations) === promise) running.delete(migrations);
    throw error;
  });
  running.set(migrations, promise);
  return promise;
};

/** The migration's statements and its history row in one D1 batch (a transaction). */
const applyMigrations = async (
  env: Record<string, unknown>,
  migrations: D1Migrations,
): Promise<void> => {
  for (const [binding, list] of Object.entries(migrations)) {
    const database = env[binding] as D1Binding | undefined;
    if (database === undefined || database === null) {
      throw new MigrationFailed({
        binding,
        migration: "",
        message: `D1 binding '${binding}' carries migrations but is not in the Worker's environment.`,
      });
    }
    try {
      await database
        .prepare(
          `CREATE TABLE IF NOT EXISTS ${MIGRATIONS_TABLE} (id TEXT PRIMARY KEY, applied_at TEXT)`,
        )
        .run();
      const { results } = await database
        .prepare(`SELECT id FROM ${MIGRATIONS_TABLE}`)
        .all<{ readonly id: string }>();
      const applied = new Set(results.map((row) => row.id));
      for (const migration of list) {
        if (applied.has(migration.id)) continue;
        await applyMigration(database, binding, migration);
      }
    } catch (cause) {
      if (cause instanceof MigrationFailed) throw cause;
      throw new MigrationFailed({
        binding,
        migration: "",
        message: `D1 migrations on '${binding}' failed: ${messageOf(cause)}`,
      });
    }
  }
};

/** Apply one migration and record it, atomically. */
const applyMigration = async (
  database: D1Binding,
  binding: string,
  migration: D1Migration,
): Promise<void> => {
  try {
    const statements = splitSqliteStatements(migration.sql);
    await database.batch([
      ...statements.map((sql) => database.prepare(sql)),
      database
        .prepare(`INSERT INTO ${MIGRATIONS_TABLE} (id, applied_at) VALUES (?, ?)`)
        .bind(migration.id, new Date().toISOString()),
    ]);
  } catch (cause) {
    throw new MigrationFailed({
      binding,
      migration: migration.id,
      message: `D1 migration '${migration.id}' on '${binding}' failed: ${messageOf(cause)}`,
    });
  }
};

/** The 500 a failed migration answers a `fetch` with, naming the migration and why. */
const migrationResponse = (error: MigrationFailed): Response =>
  new Response(error.message, {
    status: 500,
    headers: { "content-type": "text/plain; charset=utf-8" },
  });

const messageOf = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);

type SqliteToken = "semi" | "ws" | "other" | "explain" | "create" | "temp" | "trigger" | "end";
type SqliteState =
  | "invalid"
  | "start"
  | "normal"
  | "explain"
  | "create"
  | "trigger"
  | "semi"
  | "end";

// SQLite's `sqlite3_complete` state machine: a `;` ends a statement unless it
// sits inside a `CREATE [TEMP] TRIGGER ... BEGIN ... END` body. Copied from
// `packages/sql/src/SqlFile.ts` `splitSqliteStatements`, which lives beside
// deploy-time file readers, so a runtime bundle can split without importing
// `node:crypto` and the file system.
const SQLITE_TRANSITIONS: Record<SqliteState, Record<SqliteToken, SqliteState>> = {
  invalid: {
    semi: "start",
    ws: "invalid",
    other: "normal",
    explain: "explain",
    create: "create",
    temp: "normal",
    trigger: "normal",
    end: "normal",
  },
  start: {
    semi: "start",
    ws: "start",
    other: "normal",
    explain: "explain",
    create: "create",
    temp: "normal",
    trigger: "normal",
    end: "normal",
  },
  normal: {
    semi: "start",
    ws: "normal",
    other: "normal",
    explain: "normal",
    create: "normal",
    temp: "normal",
    trigger: "normal",
    end: "normal",
  },
  explain: {
    semi: "start",
    ws: "explain",
    other: "explain",
    explain: "normal",
    create: "create",
    temp: "normal",
    trigger: "normal",
    end: "normal",
  },
  create: {
    semi: "start",
    ws: "create",
    other: "normal",
    explain: "normal",
    create: "normal",
    temp: "create",
    trigger: "trigger",
    end: "normal",
  },
  trigger: {
    semi: "semi",
    ws: "trigger",
    other: "trigger",
    explain: "trigger",
    create: "trigger",
    temp: "trigger",
    trigger: "trigger",
    end: "trigger",
  },
  semi: {
    semi: "semi",
    ws: "semi",
    other: "trigger",
    explain: "trigger",
    create: "trigger",
    temp: "trigger",
    trigger: "trigger",
    end: "end",
  },
  end: {
    semi: "start",
    ws: "end",
    other: "trigger",
    explain: "trigger",
    create: "trigger",
    temp: "trigger",
    trigger: "trigger",
    end: "trigger",
  },
};

const SQLITE_IDENTIFIER_CHAR = /[A-Za-z0-9_$\u0080-￿]/;

const classifySqliteIdentifier = (identifier: string): SqliteToken => {
  switch (identifier.toLowerCase()) {
    case "explain":
      return "explain";
    case "create":
      return "create";
    case "temp":
    case "temporary":
      return "temp";
    case "trigger":
      return "trigger";
    case "end":
      return "end";
    default:
      return "other";
  }
};

/**
 * Split a SQLite script into its statements, without their terminating `;`.
 * Semicolons inside quoted strings, identifiers (`"…"`, `` `…` ``, `[…]`),
 * comments, and trigger bodies don't split. Comments before a statement stay
 * with it, and comment-only segments are dropped.
 */
const splitSqliteStatements = (sql: string): ReadonlyArray<string> => {
  const statements: string[] = [];
  let start = 0;
  let state: SqliteState = "invalid";
  let hasContent = false;
  const flush = (end: number) => {
    const statement = sql.slice(start, end).trim();
    if (hasContent && statement.length > 0) statements.push(statement);
  };
  for (let index = 0; index < sql.length; index++) {
    const char = sql[index]!;
    let token: SqliteToken;
    if (char === ";") {
      token = "semi";
    } else if (/\s/.test(char)) {
      token = "ws";
    } else if (char === "/" && sql[index + 1] === "*") {
      const end = sql.indexOf("*/", index + 2);
      index = end === -1 ? sql.length : end + 1;
      token = "ws";
    } else if (char === "-" && sql[index + 1] === "-") {
      const end = sql.indexOf("\n", index + 2);
      index = end === -1 ? sql.length : end;
      token = "ws";
    } else if (char === "'" || char === '"' || char === "`" || char === "[") {
      const end = sql.indexOf(char === "[" ? "]" : char, index + 1);
      index = end === -1 ? sql.length : end;
      token = "other";
    } else if (SQLITE_IDENTIFIER_CHAR.test(char)) {
      const identifierStart = index;
      while (index + 1 < sql.length && SQLITE_IDENTIFIER_CHAR.test(sql[index + 1]!)) index++;
      token = classifySqliteIdentifier(sql.slice(identifierStart, index + 1));
    } else {
      token = "other";
    }
    hasContent ||= token !== "semi" && token !== "ws";
    state = SQLITE_TRANSITIONS[state][token];
    if (token === "semi" && state === "start") {
      flush(index);
      start = index + 1;
      hasContent = false;
    }
  }
  flush(sql.length);
  return statements;
};
