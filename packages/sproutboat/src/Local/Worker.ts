import type { DevContext } from "@alchemy.run/cloudflare/Workers/Source";
import { dotAlchemyDirectory } from "alchemy/AlchemyContext";
import { Artifacts, createArtifactStore, makeScopedArtifacts } from "alchemy/Artifacts";
import type * as Bundle from "alchemy/Bundle/Bundle";
import * as LocalProvider from "alchemy/Local/LocalProvider";
import { Stack } from "alchemy/Stack";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import { resolveName } from "../internal/AppName.ts";
import { asBuildProps, compatibilityOf, sourceOf } from "../internal/CloudflareBuild.ts";
import {
  bundleMetadataOf,
  metadataOf,
  secretNamesOf,
  withBoundEnv,
} from "../internal/WorkerMetadata.ts";
import { moduleType, type WireBinding } from "../Metadata.ts";
import { unsupportedProps, Worker } from "../Worker.ts";
import {
  SproutboatDevEngine,
  SproutboatLocalDevBuildError,
  SproutboatLocalDevUnavailable,
  toUnavailable,
  type DevModule,
  type DevWorkerHandle,
} from "./Engine.ts";
import { LOCAL_PROVIDERS_URL } from "./Url.ts";

/** What the Worker provider keeps about a Worker it serves, outside the instance scope (a restart updates it, a delete stops it). */
interface Served {
  readonly name: string;
  readonly worker: DevWorkerHandle;
  modules: DevModule[];
}

/** `.dev.vars` (and `.dev.vars.<env>`) next to the stack are read by Wrangler's rules; the file wins over a Worker's own `env`. */
const DEV_VARS = ".dev.vars";

/**
 * The local `Sproutboat.Worker` under `alchemy dev` on Sproutboat's engine instead of workerd: Alchemy builds and watches the
 * Worker with the same source builder the Cloud provider uses, and each bundle is served by `@sproutboat/dev` in this process
 * (the same emitter, Porffor compiler and runtime the Cloud runs; compiled for this machine at `-O0`). A save rebuilds and swaps
 * make-before-break behind the same URL; a build that fails keeps the last good one serving.
 */
export const LocalWorkerProvider = () =>
  LocalProvider.make(
    Worker,
    LOCAL_PROVIDERS_URL,
    Effect.gen(function* () {
      const dev = yield* SproutboatDevEngine;
      const stack = yield* Stack;
      const dotAlchemy = yield* dotAlchemyDirectory;
      const path = yield* Path.Path;

      const served = new Map<string, Served>();

      const resolveConfig = Effect.fn(function* ({
        id,
        news,
        bindings,
      }: LocalProvider.LocalProviderInput<Worker>) {
        const props = news as Worker["Props"];
        const name = yield* resolveName(id, props.name);
        const metadata = metadataOf({ props, bindings, project: name, local: true });
        return {
          id,
          name,
          // Restart-relevant, plain data. The code arrives through the bundle stream, so it is not part of it.
          metadata,
          refused: [...unsupportedProps(props), ...metadata.unsupported],
          host: props.dev?.host ?? "localhost",
          port: props.dev?.port ?? 0,
        };
      });

      const modulesOf = (bundle: Bundle.BundleOutput, name: string) => {
        const modules: DevModule[] = [];
        for (const file of bundle.files) {
          const type = moduleType(file);
          if (type === undefined) {
            return Effect.fail(
              new SproutboatLocalDevBuildError({
                worker: name,
                message: `Worker "${name}" module ${file.path} is a data or WebAssembly module; the Sproutboat engine takes JavaScript and text modules only.`,
              }),
            );
          }
          // Source maps are large and nothing in the engine reads them.
          if (type === "sourcemap") continue;
          modules.push({ name: file.path, type, content: file.content });
        }
        return Effect.succeed(modules);
      };

      /**
       * Secrets for this Worker: the `Redacted` values of its `env`, then `.dev.vars` over them (Wrangler's rule: the file wins,
       * and a name it shares with a plain variable takes the variable's place). Names are logged, values never.
       */
      const secretsOf = Effect.fn(function* (
        config: { metadata: { bindings: WireBinding[] } },
        names: { log: boolean },
      ) {
        const library = yield* dev.library;
        const fromEnv: Record<string, string> = {};
        for (const binding of config.metadata.bindings) {
          if (binding.type === "secret_text" && typeof binding.text === "string")
            fromEnv[binding.name] = binding.text;
        }
        const projectDir = yield* Effect.sync(() => process.cwd());
        const inherited = yield* Effect.sync(() => ({ ...process.env }));
        const vars = yield* Effect.tryPromise({
          try: () =>
            library.resolveDevVars({
              projectDir,
              // Nothing is declared: a `Redacted` env value has its own value, so a missing `.dev.vars` is not a missing secret.
              declared: [],
              inherited,
            }),
          catch: toUnavailable,
        });
        if (names.log) {
          for (const warning of vars.warnings) yield* Effect.logWarning(warning);
          if (vars.used.length > 0) {
            yield* Effect.log(
              `Secrets from ${vars.used.map((file) => path.basename(file)).join(", ")}: ${Object.keys(vars.values).join(", ") || "(none)"}`,
            );
          }
        }
        return { ...fromEnv, ...vars.values };
      });

      /** The upload's metadata for a Worker, with `.dev.vars` names applied. */
      const metadataFor = Effect.fn(function* (
        config: {
          name: string;
          metadata: Parameters<typeof bundleMetadataOf>[0]["metadata"];
        },
        mainModule: string,
        secrets: Record<string, string>,
      ) {
        const base = bundleMetadataOf({
          metadata: config.metadata,
          mainModule,
          project: config.name,
          stack,
        });
        // A secret from `.dev.vars` becomes a binding of its own. One that shares a plain variable's name replaces it (the file
        // wins); one that shares a storage binding's name cannot, and is left out with a warning.
        const taken = new Map(base.bindings.map((binding) => [binding.name, binding.type]));
        const bindings = base.bindings.filter(
          (binding) =>
            !(
              binding.name in secrets &&
              (binding.type === "plain_text" || binding.type === "json")
            ),
        );
        const names = Object.keys(secrets).filter((name) => {
          const type = taken.get(name);
          if (
            type === undefined ||
            type === "plain_text" ||
            type === "json" ||
            type === "secret_text"
          )
            return true;
          return false;
        });
        for (const name of Object.keys(secrets)) {
          if (!names.includes(name))
            yield* Effect.logWarning(
              `${name} in .dev.vars is also a ${taken.get(name)} binding of ${config.name}; it is not set`,
            );
        }
        return {
          metadata: {
            ...base,
            bindings: bindings.filter((binding) => binding.type !== "secret_text"),
          },
          secrets: Object.fromEntries(names.map((name) => [name, secrets[name]!])),
        };
      });

      const attributesOf = (
        config: Effect.Success<ReturnType<typeof resolveConfig>>,
        url: string | undefined,
      ) =>
        ({
          workerId: `dev:${config.name}`,
          workerName: config.name,
          url,
          urls: url === undefined ? [] : [url],
          durableObjectNamespaces: Object.fromEntries(
            config.metadata.durableObjectClasses.map((name) => [name, name]),
          ),
          teamId: "dev",
          crons: config.metadata.crons,
          secretNames: secretNamesOf(config.metadata.bindings),
        }) satisfies Worker["Attributes"];

      // An emitter refusal carries a `reason`: the Cloud would refuse the same upload, so say so. Anything else is a compile error.
      const failBuild = (name: string, error: unknown) => {
        const { message, reason } = error as { message?: string; reason?: string };
        const detail =
          reason === undefined ? "" : ` (${reason}; the Cloud would refuse this upload too)`;
        return new SproutboatLocalDevBuildError({
          worker: name,
          message: `${message ?? String(error)}${detail}`,
        });
      };

      return {
        resolveConfig,
        stables: ({ output, config }) =>
          Effect.succeed(
            output?.workerName === config.name ? (["workerName"] as ["workerName"]) : undefined,
          ),

        start: Effect.fn(function* ({ id, fqn, news, bindings, config, invalidate }) {
          if (config.refused.length > 0) {
            return yield* new SproutboatLocalDevBuildError({
              worker: config.name,
              message: `Worker "${id}" cannot run in Sproutboat local dev: ${config.refused.join("; ")}`,
            });
          }
          const props = news as Worker["Props"];
          const engine = yield* dev.engine;
          // The engine calls `onExit` from outside any fiber; it runs its effects with this one's services.
          const run = Effect.runForkWith(yield* Effect.context<never>());

          const source = yield* sourceOf(props).pipe(
            Effect.provideService(Artifacts, makeScopedArtifacts(createArtifactStore(), fqn)),
          );
          const devContext: DevContext = {
            dotAlchemy,
            id,
            fqn,
            workerName: config.name,
            compatibility: compatibilityOf(props),
            entry: props.isExternal
              ? { kind: "external" }
              : { kind: "effect", exports: asBuildProps(props).exports ?? {} },
            stack: { name: stack.name, stage: stack.stage },
            env: withBoundEnv(props, bindings).env,
            selfUrl: undefined,
            extraOptions: props.build,
            assets: undefined,
            // Only a source that runs a workerd of its own reads these; a bundle source ignores them.
            worker: {
              bindings: [],
              durableObjectNamespaces: [],
              hyperdrives: {},
              queueConsumers: Effect.succeed([]),
              assets: undefined,
              options: {},
            },
            runtimeContext: Context.empty() as DevContext["runtimeContext"],
          };
          const handle = yield* source.dev(devContext);
          if (handle.mode !== "bundle") {
            return yield* new SproutboatLocalDevBuildError({
              worker: config.name,
              message: `Worker "${id}" is served by its own dev server (a framework source); Sproutboat local dev serves bundles only.`,
            });
          }

          const firstServe = yield* Deferred.make<
            void,
            SproutboatLocalDevUnavailable | SproutboatLocalDevBuildError
          >();
          let latest: { bundle: Bundle.BundleOutput; secrets: Record<string, string> } | undefined;

          /** Build the upload for `bundle` and serve it: the first time start the Worker, afterwards swap behind the same URL. */
          const serveBundle = Effect.fn(function* (bundle: Bundle.BundleOutput) {
            const modules = yield* modulesOf(bundle, config.name);
            const secrets = yield* secretsOf(config, { log: latest === undefined });
            latest = { bundle, secrets };
            return yield* apply(modules, secrets, bundle.files[0].path);
          });

          const apply = Effect.fn(function* (
            modules: DevModule[],
            secrets: Record<string, string>,
            mainModule: string,
          ) {
            const built = yield* metadataFor(config, mainModule, secrets);
            const existing = served.get(fqn);
            if (existing === undefined) {
              const worker = yield* Effect.tryPromise({
                try: () =>
                  engine.serve({
                    name: config.name,
                    modules,
                    metadata: built.metadata,
                    secrets: built.secrets,
                    port: config.port,
                    host: config.host,
                    onExit: (code) => {
                      // A signal (SIGINT 130, SIGKILL 137, SIGTERM 143) is the user stopping dev, not a crash.
                      if (code === 130 || code === 137 || code === 143) return;
                      // The sprout died on its own: the next plan reports an update and starts a new one.
                      run(
                        Effect.logError(
                          `${config.name} exited with status ${code}; fix it and save to rebuild`,
                        ),
                      );
                      run(invalidate);
                    },
                  }),
                catch: (error) =>
                  (error as { reason?: string }).reason === "not-bun"
                    ? toUnavailable(error)
                    : failBuild(config.name, error),
              });
              served.set(fqn, { name: config.name, worker, modules });
              return { url: worker.url, editToReadyMs: undefined };
            }
            existing.modules = modules;
            const { editToReadyMs } = yield* Effect.tryPromise({
              try: () =>
                existing.worker.update({
                  modules,
                  metadata: built.metadata,
                  secrets: built.secrets,
                }),
              catch: (error) => failBuild(config.name, error),
            });
            return { url: existing.worker.url, editToReadyMs };
          });

          let started = yield* Clock.currentTimeMillis;
          let first = true;
          yield* handle.bundles.pipe(
            Stream.tap((event) =>
              Effect.gen(function* () {
                if (event._tag === "Start") {
                  started = yield* Clock.currentTimeMillis;
                  if (!first) yield* Effect.log(`Rebuilding ${config.name}`);
                } else if (event._tag === "Error") {
                  yield* Effect.logError(`Bundle error in ${config.name}`, event.error);
                  // No first build, no Worker to hand a URL out for: fail the start with the build error.
                  if (first) yield* Deferred.fail(firstServe, failBuild(config.name, event.error));
                }
              }),
            ),
            Stream.filterMap((event) =>
              event._tag === "Success" ? Result.succeed(event.output) : Result.failVoid,
            ),
            Stream.mapEffect((bundle) =>
              serveBundle(bundle).pipe(
                Effect.exit,
                Effect.tap((exit) =>
                  Effect.gen(function* () {
                    if (Exit.isSuccess(exit)) {
                      const elapsed = (yield* Clock.currentTimeMillis) - started;
                      yield* Effect.log(
                        first
                          ? `${config.name} is running at ${exit.value.url} (built and compiled in ${(elapsed / 1000).toFixed(1)} s)`
                          : `${config.name} reloaded in ${(elapsed / 1000).toFixed(1)} s (the old build served meanwhile)`,
                      );
                      if (first) {
                        first = false;
                        yield* Deferred.succeed(firstServe, undefined);
                      }
                    } else {
                      const error = Cause.squash(exit.cause);
                      yield* Effect.logError(
                        `${config.name}: the build was not served; the previous one keeps serving`,
                        error,
                      );
                      if (first)
                        yield* Deferred.fail(firstServe, error as SproutboatLocalDevBuildError);
                    }
                  }),
                ),
              ),
            ),
            Stream.runDrain,
            Effect.ensuring(
              Deferred.fail(
                firstServe,
                new SproutboatLocalDevBuildError({
                  worker: config.name,
                  message: "the bundle stream ended before the first build",
                }),
              ).pipe(Effect.ignore),
            ),
            Effect.forkScoped,
          );

          // .dev.vars changes: read them again and swap in a build with the new secrets, from the bundle already served.
          const fs = yield* FileSystem.FileSystem;
          const projectDir = yield* Effect.sync(() => process.cwd());
          yield* fs.watch(projectDir).pipe(
            Stream.filter((event) => path.basename(event.path).startsWith(DEV_VARS)),
            Stream.debounce("200 millis"),
            Stream.mapEffect(() =>
              Effect.gen(function* () {
                const current = served.get(fqn);
                if (current === undefined || latest === undefined) return;
                const secrets = yield* secretsOf(config, { log: true });
                latest = { ...latest, secrets };
                yield* Effect.log(`${DEV_VARS} changed: reloading ${config.name}`);
                yield* apply(current.modules, secrets, latest.bundle.files[0].path);
              }).pipe(
                Effect.catchCause((cause) =>
                  Effect.logError(
                    `Failed to reload ${config.name} after a ${DEV_VARS} change`,
                    Cause.squash(cause),
                  ),
                ),
              ),
            ),
            Stream.runDrain,
            Effect.ignoreCause,
            Effect.forkScoped,
          );

          yield* Deferred.await(firstServe);
          const url = served.get(fqn)?.worker.url;
          return attributesOf(config, url);
        }),

        stop: Effect.fn(function* ({ fqn }) {
          const current = served.get(fqn);
          if (current === undefined) return;
          served.delete(fqn);
          yield* Effect.promise(() => current.worker.stop());
        }),
      } satisfies LocalProvider.LocalProviderSpec<
        Worker,
        Effect.Success<ReturnType<typeof resolveConfig>>,
        ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
      >;
    }),
  );
