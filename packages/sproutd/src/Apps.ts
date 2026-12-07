import type { WorkerDescription } from "@alchemy.run/workerd";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Stack } from "alchemy/Stack";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Redacted from "effect/Redacted";
import type * as Scope from "effect/Scope";
import {
  appsToSync,
  buildAll,
  compileAll,
  localFailure,
  readStamp,
  rootOf,
} from "./internal/AppsBuild.ts";
import { syncApps } from "./internal/AppsSync.ts";
import { openBoxSsh, openBoxSshForDelete } from "./internal/BoxSsh.ts";
import { AppsSyncFailed } from "./internal/Errors.ts";
import * as Unit from "./internal/Unit.ts";
import type { Providers } from "./Providers.ts";

/** Where a compile kit comes from, in place of the GitHub release of the pool's version. */
export interface KitSource {
  /**
   * A URL of the kit tarball, or, for a compile on the deploy machine, a
   * local directory holding an unpacked kit (an unreleased build).
   */
  source?: string;
  /** The kit tarball's SHA-256. Defaults to the one pinned for the version. */
  checksum?: string;
}

/** What {@link Apps} takes. */
export interface AppsProps {
  /** The box's address. */
  host: string;
  /**
   * The SSH user: root, or a user with passwordless `sudo`.
   * @default "root"
   */
  user?: string;
  /** The user's private key, in PEM. */
  privateKey: Redacted.Redacted<string>;
  /**
   * The box's SSH host key, `"<type> <base64>"`: pass the one
   * `Sproutd.Install` reports as `hostKey`, which it pinned or recorded on
   * first contact. A box that presents another key is refused with
   * `Sproutd.HostKeyMismatch` before anything runs on it. When it is unset,
   * the first connection records the key (trust on first use) and the rest of
   * the deploy holds to it.
   */
  hostKey?: string;
  /** The sproutd release the box runs: the version of the kit the apps are compiled with. */
  version: string;
  /** The folder `sproutd serve` watches, as `Sproutd.Install` reports it. */
  appsDir: string;
  /** The pool's name: the folder under `.alchemy/sproutd` the apps are built in. */
  pool: string;
  /**
   * Where apps are compiled: on the deploy machine with the kit, or on the box.
   * @default "local"
   */
  compile?: "local" | "box";
  /** Where the compile kit comes from, when it is not the release's. */
  kit?: KitSource;
  /** The Workers the pool hosts, as their pool collected them. */
  workers: WorkerDescription[];
  /**
   * The `hash` of the `Sproutd.Build` that compiled these apps for
   * `version`. When the apps compiled on this machine are that build, they
   * are shipped as they are; otherwise (another checkout, a cleaned
   * `.alchemy`, no build) they are built again first.
   */
  build?: string;
  /**
   * The pool that claims the box, as `Sproutd.Install` reports it in
   * `owner`. A box another pool claims is refused with
   * `Sproutd.BoxClaimed`, and its apps are never removed.
   */
  owner?: string;
  /**
   * Whether this stack creates the box and deletes it (see
   * `Sproutd.Install`'s `ownsBox`): a box that does not answer at delete
   * time is then taken as gone with its Server.
   * @default false
   */
  ownsBox?: boolean;
}

/** What {@link Apps} produces. */
export interface AppsAttributes {
  /** The names of the apps on the box. */
  apps: string[];
  /** A hash of every app's inputs: a change to any of them redeploys. */
  hash: string;
  /** The box's SSH host key the deploy held to, `"<type> <base64>"`. */
  hostKey: string;
  /** The sproutd release the apps were compiled for and are served by. */
  version: string;
}

/** The resource type of {@link Apps}. */
export interface Apps extends Resource<
  "Sproutd.Apps",
  AppsProps,
  AppsAttributes,
  never,
  Providers
> {}

/**
 * The Workers of one sproutd pool, compiled and hot-deployed onto its box.
 * It ships what `Sproutd.Build` compiled (building again when this machine
 * does not hold that build) and syncs the apps over SSH: a changed app is
 * swapped in between requests, with no restart, and a Worker that is gone is
 * removed. Deleting it removes the apps; sproutd keeps their data.
 *
 * When the deploy moves the box to a new sproutd version and its apps fail
 * to deploy, the box goes back to the release it ran before, with the apps
 * it served, and the deploy fails; the next deploy switches to the new
 * version again and retries. It owns every app in the folder sproutd
 * watches, not only the ones it deployed: one box hosts one pool, and a box
 * another pool claims is refused with `Sproutd.BoxClaimed`.
 *
 * A sproutd pool Layer (`SproutdHetzner.Server`, `SproutdSsh.Host`)
 * declares it: use one of those rather than this resource.
 *
 * ### Deploying apps
 * **Example:** The apps of a pool, after its install
 * ```typescript
 * const apps = yield* Sproutd.Apps("DefaultApps", {
 *   host: "203.0.113.10",
 *   privateKey: Redacted.make(key),
 *   version: "2026.12.22",
 *   appsDir: install.appsDir,
 *   pool: "rooms-dev-default",
 *   workers: pool.workers,
 * });
 * ```
 *
 * @resource
 * @product Apps
 */
export const Apps = Resource<Apps>("Sproutd.Apps");

/**
 * Where each app's release folder lives on the box, outside the watched
 * folder, as `Sproutd.Install` creates it.
 */
export const RELEASES_DIR = "/srv/sproutd/releases";

const userOf = (props: AppsProps) => props.user ?? "root";

const privateKeyOf = (props: AppsProps): string =>
  Redacted.isRedacted(props.privateKey)
    ? Redacted.value(props.privateKey)
    : String(props.privateKey as unknown);

/** The release name of `version` on the box, for a script: a folder name, checked like the install's. */
const VERSION = /^[0-9A-Za-z][0-9A-Za-z._-]{0,63}$/;

/**
 * The provider of {@link Apps}: ship the build (building it again when this
 * machine lacks it) on reconcile, going back to the release the box ran when
 * a version change's apps fail; remove every app on delete.
 *
 * @internal
 */
export const AppsProvider = () =>
  Provider.effect(
    Apps,
    Effect.gen(function* () {
      const stack = yield* Stack;
      const context = yield* Effect.context<
        | FileSystem.FileSystem
        | Path.Path
        | SecureRandom.SecureRandom
        | ChildProcessSpawner.ChildProcessSpawner
        | Scope.Scope
      >();
      const stackOf = { name: stack.name, stage: stack.stage };

      const reconcile = Effect.fn(function* ({
        news,
        output,
      }: {
        news: AppsProps;
        output: AppsAttributes | undefined;
      }) {
        if (!VERSION.test(news.version)) {
          return yield* localFailure("validate")({
            message: `'${news.version}' is not a sproutd release version.`,
          });
        }
        const ssh = yield* openBoxSsh({
          host: news.host,
          user: userOf(news),
          privateKey: privateKeyOf(news),
          hostKey: news.hostKey ?? output?.hostKey,
        }).pipe(
          Effect.catchTag("Hetzner.SshError", (error) =>
            Effect.fail(localFailure("open SSH")(error)),
          ),
        );
        return yield* Effect.ensuring(
          Effect.gen(function* () {
            const sudo =
              (yield* ssh
                .run("id -u", { timeoutMs: 120_000 })
                .pipe(
                  Effect.mapError((error) => localFailure("open SSH")(error)),
                )).stdout.trim() !== "0";
            // A version whose apps failed last time is pending on the box:
            // switch to it again before its apps go up.
            yield* ssh
              .run(Unit.resumeScript({ version: news.version, sudo }), { timeoutMs: 600_000 })
              .pipe(
                Effect.mapError(
                  (error) =>
                    new AppsSyncFailed({
                      host: news.host,
                      step: "resume",
                      message: `switching '${news.host}' to sproutd ${news.version} failed: ${(error.stderr ?? error.message).trim().split("\n").at(-1)}`,
                    }),
                ),
              );
            const previous = output?.version;
            const deploy = Effect.gen(function* () {
              const root = yield* rootOf(news.pool);
              let hash = news.build;
              if (hash === undefined || (yield* readStamp(root)) !== hash) {
                const built = yield* buildAll(news, stackOf).pipe(
                  Effect.catchTag("PlatformError", (cause) =>
                    Effect.fail(localFailure("bundle")(cause)),
                  ),
                );
                hash = built.hash;
                yield* compileAll({
                  input: news,
                  root,
                  built: built.built,
                  hash,
                  ssh,
                  host: news.host,
                });
              }
              const apps = yield* appsToSync(root, news.workers);
              yield* syncApps({
                ssh,
                appsDir: news.appsDir,
                releasesDir: RELEASES_DIR,
                apps,
                removeMissing: true,
                ...(news.owner === undefined ? {} : { owner: news.owner }),
              });
              return {
                apps: apps.map((app) => app.name),
                hash,
                hostKey: ssh.hostKey,
                version: news.version,
              } satisfies AppsAttributes;
            });
            if (previous === undefined || previous === news.version || !VERSION.test(previous)) {
              return yield* deploy;
            }
            // A version change: when its apps fail, the box goes back to the
            // release it ran, which serves the apps it served (the sync put
            // their links back), and the new one is kept pending.
            return yield* deploy.pipe(
              Effect.tapError(() =>
                ssh
                  .run(Unit.revertScript({ from: news.version, to: previous, sudo }), {
                    timeoutMs: 600_000,
                  })
                  .pipe(
                    Effect.tap((result) =>
                      Effect.logWarning(
                        result.stdout.includes("reverted=")
                          ? `The apps for sproutd ${news.version} failed on '${news.host}': it is back on sproutd ${previous}, with the apps it served. The next deploy switches to ${news.version} again.`
                          : `The apps for sproutd ${news.version} failed on '${news.host}', which no longer runs it: nothing to go back from.`,
                      ),
                    ),
                    Effect.catch((error) =>
                      Effect.logError(
                        `The apps for sproutd ${news.version} failed on '${news.host}', and going back to sproutd ${previous} failed too: ${(error.stderr ?? error.message).trim().split("\n").at(-1)}`,
                      ),
                    ),
                  ),
              ),
            );
          }),
          ssh.close,
        );
      });

      // Deleting removes every app of the pool from the watched folder, and
      // fails when it cannot: a box that answers keeps its state row until its
      // apps are gone. A daemon that is not running needs no reload; a box
      // that no longer resolves (or does not answer, when the stack deletes
      // it) has nothing left to remove; a box another pool claims is left as
      // it is.
      const remove = Effect.fn(function* ({
        olds,
        output,
      }: {
        olds: AppsProps | undefined;
        output: AppsAttributes | undefined;
      }) {
        if (olds === undefined) return;
        const ssh = yield* openBoxSshForDelete({
          host: olds.host,
          user: userOf(olds),
          privateKey: privateKeyOf(olds),
          hostKey: olds.hostKey ?? output?.hostKey,
          ownsBox: olds.ownsBox,
        }).pipe(
          Effect.catchTag("Hetzner.SshError", (error) =>
            Effect.fail(localFailure("open SSH")(error)),
          ),
        );
        if (ssh === undefined) return;
        yield* Effect.ensuring(
          syncApps({
            ssh,
            appsDir: olds.appsDir,
            releasesDir: RELEASES_DIR,
            apps: [],
            removeMissing: true,
            daemonMayBeGone: true,
            ...(olds.owner === undefined ? {} : { owner: olds.owner }),
          }).pipe(
            Effect.catchTag("Sproutd.BoxClaimed", (claimed) =>
              Effect.logWarning(`${claimed.message} Its apps were left as they are.`),
            ),
          ),
          ssh.close,
        );
      });

      return Apps.Provider.of({
        stables: [],
        // Apps live on a box no API lists: an empty list is the honest answer.
        list: () => Effect.succeed([]),
        diff: Effect.fn(function* ({ news, olds, output }) {
          if (output === undefined || !isResolved(news)) return undefined;
          const previous = olds as AppsProps | undefined;
          if (previous !== undefined && news.host !== previous.host) {
            return { action: "replace" } as const;
          }
          // With a build, the Workers' code is in `build` (its hash): a change
          // to it is an update. Without one, bundle to see whether it changed.
          if ((news as AppsProps).build !== undefined) return undefined;
          const { hash } = yield* buildAll(news as AppsProps, stackOf).pipe(
            Effect.provideContext(context),
          );
          return hash === output.hash ? undefined : ({ action: "update" } as const);
        }),
        reconcile: (input) =>
          reconcile({
            news: input.news as AppsProps,
            output: input.output as AppsAttributes | undefined,
          }).pipe(Effect.provideContext(context)),
        delete: (input) =>
          remove({
            olds: input.olds as AppsProps | undefined,
            output: input.output as AppsAttributes | undefined,
          }).pipe(Effect.provideContext(context)),
      });
    }),
  );
