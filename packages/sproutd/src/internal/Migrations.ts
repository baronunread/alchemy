/**
 * D1 migrations for the sproutd pool. A workerd pool applies them through its
 * admin Worker; sproutd has none, and each app's D1 is private to it, so the
 * pool bakes the migrations into the Worker's bundle and the app applies them
 * once, before its first request uses the database.
 *
 * This module is imported by the generated entry through
 * `@alchemy.run/sproutd/Bridge`, so it must stay free of resource providers
 * and pool code. It is a stub: a later change implements it.
 *
 * @internal
 */
import type { WorkerDescription } from "@alchemy.run/workerd";
import * as Effect from "effect/Effect";
import type { MigrationFailed } from "./Errors.ts";
import { notImplemented } from "./Stub.ts";

/** One migration: its id, which orders it, and the SQL it runs. */
export interface D1Migration {
  /** The migration's id: its file name, such as `0001_items.sql`. */
  readonly id: string;
  /** The SQL the migration runs. */
  readonly sql: string;
}

/** The migrations of a Worker's D1 databases, in order, by the binding's name. */
export type D1Migrations = Readonly<Record<string, ReadonlyArray<D1Migration>>>;

/**
 * Wrap a Worker's entrypoint so its D1 migrations run once, on the first
 * `fetch`, `scheduled` or `queue` of the process: for each D1 binding it
 * creates `d1_migrations` if missing and applies each migration that is not
 * recorded, in order.
 *
 * Same shape as `withSqlMigrations`, which the workerd pool uses for Durable
 * Object SQL. A failed migration answers the request with a 500 that names it.
 */
export const withD1Migrations = <Entrypoint>(
  _entrypoint: Entrypoint,
  _migrations: D1Migrations,
): Entrypoint => {
  throw notImplemented("withD1Migrations");
};

/**
 * Read the migration files the Worker's D1 databases declared. `readDir`
 * lists one directory's migrations in order.
 */
export const collectD1Migrations = (
  _worker: WorkerDescription,
  _readDir: (dir: string) => Effect.Effect<ReadonlyArray<D1Migration>, MigrationFailed>,
): Effect.Effect<D1Migrations, MigrationFailed> =>
  Effect.die(notImplemented("collectD1Migrations"));
