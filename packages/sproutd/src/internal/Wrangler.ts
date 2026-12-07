/**
 * A Worker's description as the `wrangler.jsonc` that `sproutd serve` and the
 * compile kit read, plus the refusals of plan 2.4 and 2.6: every binding and
 * Worker feature sproutd cannot run is a typed error raised while planning.
 *
 * A stub: a later change implements it, and may refine the fields below.
 *
 * @internal
 */
import type { WorkerDescription } from "@alchemy.run/workerd";
import * as Effect from "effect/Effect";
import type { SproutdRefusal } from "./Errors.ts";
import { notImplemented } from "./Stub.ts";

/** The `wrangler.jsonc` the pool writes for one Worker, as a JSON object. */
export interface WranglerConfig {
  readonly name: string;
  readonly main: string;
  readonly compatibility_date: string;
  readonly compatibility_flags: ReadonlyArray<string>;
  /** `dev.port` is the Worker's own listen port. */
  readonly dev: { readonly port: number };
  readonly [field: string]: unknown;
}

/** What a Worker's description becomes: its wrangler file and what the pool does beside it. */
export interface WranglerOutput {
  readonly config: WranglerConfig;
  /** The names of the Worker's secret bindings: never in `config`, written to `secrets.env`. */
  readonly secretNames: ReadonlyArray<string>;
  /** `sproutd serve` needs `--experimental`: the Worker has a service, an Analytics Engine or an assets binding. */
  readonly experimental: boolean;
}

/**
 * Turn one Worker's description into its wrangler config. `port` is its
 * listen port and `mainPath` the path of its bundled entry, as the kit sees it.
 */
export const toWrangler = (
  _worker: WorkerDescription,
  _options: { readonly port: number; readonly mainPath: string },
): Effect.Effect<WranglerOutput, SproutdRefusal> => Effect.die(notImplemented("toWrangler"));

/**
 * Check the Workers of one pool together: a KV, D1 or R2 name bound by two
 * Workers is refused, because sproutd keeps each app's data private to it.
 */
export const checkPool = (
  _workers: ReadonlyArray<WorkerDescription>,
): Effect.Effect<void, SproutdRefusal> => Effect.die(notImplemented("checkPool"));
