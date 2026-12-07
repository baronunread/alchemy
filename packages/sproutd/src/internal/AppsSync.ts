/**
 * Hot-deploy compiled apps to the box over SSH: upload each app into a release
 * folder outside the folder `sproutd serve` watches, swap a symlink onto it
 * atomically, reload and probe. Nothing is ever staged inside the watched
 * folder (plan 2.3).
 *
 * A stub: a later change implements it.
 *
 * @internal
 */
import type { SshClient, SshServices } from "@alchemy.run/hetzner";
import * as Effect from "effect/Effect";
import type * as Redacted from "effect/Redacted";
import type { AppsSyncFailed } from "./Errors.ts";
import { notImplemented } from "./Stub.ts";

/** One compiled app to put on the box. */
export interface AppToSync {
  /** The app's name: its folder in the watched directory. */
  readonly name: string;
  /** The local directory holding `module.so`, `wrangler.jsonc`, `build.json` and any `assets/`. */
  readonly dir: string;
  /** The app's secrets, written to `secrets.env` (0600) on the box. */
  readonly secrets: Readonly<Record<string, Redacted.Redacted<string>>>;
}

/** What a sync did, by app name. */
export interface SyncResult {
  readonly deployed: ReadonlyArray<string>;
  readonly unchanged: ReadonlyArray<string>;
  readonly removed: ReadonlyArray<string>;
}

/**
 * Put `apps` on the box: upload to `releasesDir`, swap the symlinks in
 * `appsDir`, remove apps no longer listed when `removeMissing` is set, ask
 * `sproutd serve` to reload and wait until each app serves its new version.
 */
export const syncApps = (_options: {
  readonly ssh: SshClient;
  readonly appsDir: string;
  readonly releasesDir: string;
  readonly apps: ReadonlyArray<AppToSync>;
  readonly removeMissing: boolean;
}): Effect.Effect<SyncResult, AppsSyncFailed, SshServices> =>
  Effect.die(notImplemented("syncApps"));
