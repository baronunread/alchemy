import { dotAlchemyDirectory } from "alchemy/AlchemyContext";
import * as RpcProvider from "alchemy/Local/RpcProvider";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";

/**
 * Local dev needs `@sproutboat/dev` (the engine `sproutboat dev` runs on), Bun, and a C compiler. Anything missing is this error
 * with the one-line fix, never a fallback to another runtime.
 */
export class SproutboatLocalDevUnavailable extends Data.TaggedError(
  "SproutboatLocalDevUnavailable",
)<{
  readonly message: string;
  /** `not-bun`, `engine-missing`, `engine-version`, `platform`, `compiler` or `toolchain`. */
  readonly reason: string;
}> {}

/** The Worker the engine refused or could not build: the emitter's reason (the Cloud would refuse it too) or the compile error. */
export class SproutboatLocalDevBuildError extends Data.TaggedError("SproutboatLocalDevBuildError")<{
  readonly message: string;
  readonly worker: string;
}> {}

// `@sproutboat/dev` is an optional peer: it is loaded when a Worker is first served locally, never at import, so a Cloud-only
// stack (or Node) never needs it. These are the parts of its API this package uses.
export interface DevModule {
  readonly name: string;
  readonly type: "esm" | "cjs" | "text" | "sourcemap";
  readonly content: string | Uint8Array;
}

export type DevLogEvent =
  | { kind: "info" | "warn" | "error"; message: string }
  | { kind: "output"; stream: "stdout" | "stderr"; worker: string; line: string };

export interface DevWorkerHandle {
  readonly name: string;
  readonly url: string;
  update(next: {
    modules: DevModule[];
    metadata: unknown;
    secrets?: Record<string, string>;
  }): Promise<{ editToReadyMs: number }>;
  stop(): Promise<void>;
}

export interface DevEngineHandle {
  readonly stateDir: string;
  resourceFile(id: string): string;
  serve(worker: {
    name: string;
    modules: DevModule[];
    metadata: unknown;
    secrets?: Record<string, string>;
    port?: number;
    host?: string;
    onExit?: (code: number) => void;
  }): Promise<DevWorkerHandle>;
  close(): Promise<void>;
}

export interface DevDevVars {
  values: Record<string, string>;
  used: string[];
  warnings: string[];
}

export interface DevLibrary {
  readonly ENGINE_API: number;
  createDevEngine(options: {
    stateDir: string;
    buildDir: string;
    log?: (event: DevLogEvent) => void;
  }): Promise<DevEngineHandle>;
  resolveDevVars(input: {
    projectDir: string;
    envName?: string;
    envFiles?: string[];
    declared: readonly string[];
    inherited: Record<string, string | undefined>;
    required?: boolean;
  }): Promise<DevDevVars>;
  resourceFile(stateDir: string, id: string): string;
}

/** The engine API this package is written against (`ENGINE_API` of `@sproutboat/dev`). */
export const ENGINE_API = 1;

const fixFor = (reason: string | undefined, fallback: string): string =>
  reason === "not-bun"
    ? "Start it with Bun: `bun alchemy dev` (the dev sidecar runs on the runtime alchemy was started with)."
    : fallback;

/** A typed `DevEngineUnavailable` from the library (it carries `reason` and `fix`) or any other failure, as this package's error. */
export const toUnavailable = (error: unknown): SproutboatLocalDevUnavailable => {
  const { message, reason, fix } = error as { message?: string; reason?: string; fix?: string };
  if (typeof reason === "string") {
    return new SproutboatLocalDevUnavailable({
      reason,
      message: `Sproutboat local dev is unavailable: ${message ?? reason}${fix ? ` (${fix})` : ""}`,
    });
  }
  return new SproutboatLocalDevUnavailable({
    reason: "engine-missing",
    message: `Sproutboat local dev is unavailable: ${message ?? String(error)}`,
  });
};

/**
 * Load `@sproutboat/dev`. `SPROUTBOAT_DEV_ENGINE` names another module (a path or a specifier) when a checkout of the engine
 * should be used instead of the published package.
 */
export const loadDevLibrary: Effect.Effect<DevLibrary, SproutboatLocalDevUnavailable> = Effect.gen(
  function* () {
    if ((globalThis as { Bun?: unknown }).Bun === undefined) {
      return yield* new SproutboatLocalDevUnavailable({
        reason: "not-bun",
        message: `Sproutboat local dev runs on Bun, and this process is not Bun. ${fixFor("not-bun", "")}`,
      });
    }
    const specifier = yield* Config.String("SPROUTBOAT_DEV_ENGINE").pipe(
      Config.withDefault("@sproutboat/dev"),
      Effect.orDie,
    );
    const library = yield* Effect.tryPromise({
      try: (): Promise<DevLibrary> => import(specifier),
      catch: (cause) =>
        new SproutboatLocalDevUnavailable({
          reason: "engine-missing",
          message:
            `Sproutboat local dev needs the dev engine, and \`${specifier}\` did not load (${(cause as Error).message}). ` +
            "Install it: `bun add -d @sproutboat/dev`.",
        }),
    });
    // `ENGINE_API` 1 shipped before these two existed: an engine without them fails later with a TypeError, so say what is wrong now.
    if (
      typeof library.resourceFile !== "function" ||
      typeof library.resolveDevVars !== "function"
    ) {
      return yield* new SproutboatLocalDevUnavailable({
        reason: "engine-version",
        message: `Sproutboat local dev found \`${specifier}\`, which is too old: it has no \`resourceFile\` or \`resolveDevVars\`. Install a newer \`@sproutboat/dev\`.`,
      });
    }
    if (library.ENGINE_API !== ENGINE_API) {
      return yield* new SproutboatLocalDevUnavailable({
        reason: "engine-version",
        message: `Sproutboat local dev found \`${specifier}\` with engine API ${String(library.ENGINE_API)}, and this provider needs ${ENGINE_API}. Install a matching \`@sproutboat/dev\`.`,
      });
    }
    return library;
  },
);

/**
 * The shared engine of a stack build: one engine (one build directory) for every Worker served locally, started the first time
 * something needs it and closed with the layer.
 */
export class SproutboatDevEngine extends Context.Service<
  SproutboatDevEngine,
  {
    readonly library: Effect.Effect<DevLibrary, SproutboatLocalDevUnavailable>;
    readonly engine: Effect.Effect<DevEngineHandle, SproutboatLocalDevUnavailable>;
    /** Where the engine keeps KV, D1, R2, Durable Object and queue state: `.alchemy/local/sproutboat`. */
    readonly stateDir: Effect.Effect<string>;
    /** Engine and provider messages, as `Effect.log` lines. */
    readonly log: (event: DevLogEvent) => void;
  }
>()("alchemy/sproutboat/DevEngine") {}

const makeDevEngineServices = () =>
  RpcProvider.providerServicesEffect(
    Effect.gen(function* () {
      const dotAlchemy = yield* dotAlchemyDirectory;
      const path = yield* Path.Path;
      const stateDir = path.resolve(dotAlchemy, "local", "sproutboat");
      const buildDir = path.resolve(dotAlchemy, "local", "sproutboat-build");
      return Layer.effect(
        SproutboatDevEngine,
        Effect.gen(function* () {
          const scope = yield* Effect.scope;
          const services = yield* Effect.context<never>();
          const run = Effect.runForkWith(services);
          const log = (event: DevLogEvent) => {
            // The emitter warns that a pinned id is ignored "on the Cloud"; locally the engine honours it, so the line is noise.
            if (event.kind !== "output" && /pin an account-level id/.test(event.message)) return;
            if (event.kind === "output") {
              run(
                (event.stream === "stderr" ? Effect.logWarning : Effect.logInfo)(
                  `[${event.worker}] ${event.line}`,
                ),
              );
            } else {
              run(
                (event.kind === "error"
                  ? Effect.logError
                  : event.kind === "warn"
                    ? Effect.logWarning
                    : Effect.logInfo)(event.message),
              );
            }
          };
          let created: DevEngineHandle | undefined;
          const engine = yield* Effect.cached(
            Effect.gen(function* () {
              const library = yield* loadDevLibrary;
              return yield* Effect.tryPromise({
                try: () => library.createDevEngine({ stateDir, buildDir, log }),
                catch: toUnavailable,
              }).pipe(
                Effect.tap((made) =>
                  Effect.sync(() => {
                    created = made;
                  }),
                ),
              );
            }),
          );
          // Workers stop themselves with their instances; this closes what is left (the broker, the proxies) at provider shutdown.
          yield* Scope.addFinalizer(
            scope,
            Effect.promise(async () => {
              await created?.close();
            }),
          );
          return SproutboatDevEngine.of({
            library: loadDevLibrary,
            engine,
            stateDir: Effect.succeed(stateDir),
            log,
          });
        }),
      );
    }),
  );

let _devEngineServices: ReturnType<typeof makeDevEngineServices> | undefined;

/**
 * The shared dev engine layer. Like Cloudflare's `localRuntimeServices()` it is a module-memoized layer reference, so the local
 * Worker, D1, Queue and Consumer providers composed with it share one engine per stack build. Under `alchemy dev` it is built
 * in the sidecar (the RPC proxy gates it empty in the user's process).
 */
export const sproutboatDevServices = () => (_devEngineServices ??= makeDevEngineServices());
