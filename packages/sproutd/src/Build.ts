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
import type { KitSource } from "./Apps.ts";
import { buildAll, compileAll, localFailure } from "./internal/AppsBuild.ts";
import { openBoxSsh } from "./internal/BoxSsh.ts";
import { InstallFailed } from "./internal/Errors.ts";
import type { Providers } from "./Providers.ts";

/** What {@link Build} takes. */
export interface BuildProps {
  /** The pool's name: the folder under `.alchemy/sproutd` the apps are built in. */
  pool: string;
  /** The sproutd release the apps are compiled for, as a date version such as `"2026.12.22"`. */
  version: string;
  /**
   * Where apps are compiled: on the deploy machine with the kit, or on the box.
   * @default "local"
   */
  compile?: "local" | "box";
  /** Where the compile kit comes from, when it is not the release's. */
  kit?: KitSource;
  /** The Workers the pool hosts, as their pool collected them. */
  workers: WorkerDescription[];
  /** The box's address, for `compile: "box"`. */
  host?: string;
  /**
   * The SSH user, for `compile: "box"`.
   * @default "root"
   */
  user?: string;
  /** The user's private key, in PEM, for `compile: "box"`. */
  privateKey?: Redacted.Redacted<string>;
  /** The box's SSH host key, `"<type> <base64>"`, for `compile: "box"`. */
  hostKey?: string;
}

/** What {@link Build} produces. */
export interface BuildAttributes {
  /** The sproutd release the apps were compiled for. */
  version: string;
  /** A hash of every app's inputs, the version and where they were compiled. */
  hash: string;
  /**
   * The box's SSH host key a `compile: "box"` held to, `"<type> <base64>"`:
   * pinned for every later compile there. Unset for a compile on the deploy
   * machine.
   */
  hostKey?: string | undefined;
}

/** The resource type of {@link Build}. */
export interface Build extends Resource<
  "Sproutd.Build",
  BuildProps,
  BuildAttributes,
  never,
  Providers
> {}

/** A release version: a folder name on the box, so it stays a single safe path segment. */
const VERSION = /^[0-9A-Za-z][0-9A-Za-z._-]{0,63}$/;

/**
 * The apps of one sproutd pool, compiled for one sproutd version before
 * anything on the box changes. It bundles every Worker, fetches the compile
 * kit for the version and checks it against its pinned SHA-256, and compiles
 * each app (on the deploy machine, or on the box with `compile: "box"`).
 *
 * `Sproutd.Install` takes its `version`, so a new version is switched to
 * only once every app compiled for it: a kit that cannot be fetched, a kit
 * whose checksum is not pinned, or an app that does not compile fails here,
 * and the box keeps serving the version it runs. `Sproutd.Apps` then ships
 * what this built.
 *
 * A sproutd pool Layer (`SproutdHetzner.Server`, `SproutdSsh.Host`)
 * declares it: use one of those rather than this resource.
 *
 * ### Building apps
 * **Example:** The apps of a pool, compiled before its install
 * ```typescript
 * const build = yield* Sproutd.Build("DefaultBuild", {
 *   pool: "rooms-dev-default",
 *   version: "2026.12.22",
 *   workers: pool.workers,
 * });
 * ```
 *
 * @resource
 * @product Build
 */
export const Build = Resource<Build>("Sproutd.Build");

type ReconcileInput = Parameters<NonNullable<Provider.ProviderService<Build>["reconcile"]>>[0];
type DiffInput = Parameters<NonNullable<Provider.ProviderService<Build>["diff"]>>[0];

/**
 * The provider of {@link Build}: bundle and compile on reconcile; nothing on
 * the box to delete.
 *
 * @internal
 */
export const BuildProvider = () =>
  Provider.effect(
    Build,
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

      const reconcile = Effect.fn(function* ({ news, output }: ReconcileInput) {
        if (!VERSION.test(news.version)) {
          return yield* new InstallFailed({
            host: news.host ?? "localhost",
            step: "validate",
            message:
              `'${news.version}' is not a sproutd release version: use the release's date, ` +
              `such as "2026.12.22".`,
          });
        }
        const { root, built, hash } = yield* buildAll(news, stackOf).pipe(
          Effect.catchTag("PlatformError", (cause) => Effect.fail(localFailure("bundle")(cause))),
        );
        const host = news.host ?? "localhost";
        if (news.compile === "box") {
          if (news.host === undefined || news.privateKey === undefined) {
            return yield* localFailure("open SSH")({
              message: `compile: "box" needs the box's host and private key.`,
            });
          }
          const ssh = yield* openBoxSsh({
            host: news.host,
            user: news.user ?? "root",
            privateKey: Redacted.isRedacted(news.privateKey)
              ? Redacted.value(news.privateKey)
              : String(news.privateKey as unknown),
            // An explicit key wins; otherwise the one recorded on the first compile.
            hostKey: news.hostKey ?? output?.hostKey,
          }).pipe(
            Effect.catchTag("Hetzner.SshError", (error) =>
              Effect.fail(localFailure("open SSH")(error)),
            ),
          );
          yield* Effect.ensuring(
            compileAll({ input: news, root, built, hash, ssh, host }),
            ssh.close,
          );
          return { version: news.version, hash, hostKey: ssh.hostKey } satisfies BuildAttributes;
        } else {
          yield* compileAll({ input: news, root, built, hash, host });
        }
        return { version: news.version, hash } satisfies BuildAttributes;
      });

      return Build.Provider.of({
        stables: [],
        // A build lives on the deploy machine: there is nothing to list.
        list: () => Effect.succeed([]),
        diff: Effect.fn(function* ({ news, output }: DiffInput) {
          if (output === undefined || !isResolved(news)) return undefined;
          // The Workers' code is not in the props: bundle to see whether it changed.
          const { hash } = yield* buildAll(news as BuildProps, stackOf).pipe(
            Effect.provideContext(context),
          );
          return hash === output.hash ? undefined : ({ action: "update" } as const);
        }),
        reconcile: (input: ReconcileInput) => reconcile(input).pipe(Effect.provideContext(context)),
        // The compiled apps are a cache on the deploy machine; the box's copy is Apps'.
        delete: () => Effect.void,
      });
    }),
  );
