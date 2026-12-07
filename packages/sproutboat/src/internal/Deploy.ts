import { createHash } from "node:crypto";
import * as Sproutboat from "@distilled.cloud/sproutboat";
import * as Data from "effect/Data";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import type { WireBinding } from "../Metadata.ts";

/** A build ended `failed` or `canceled`. `code` is the Cloud's, for example `abi_rejected`. */
export class BuildFailed extends Data.TaggedError("SproutboatBuildFailed")<{
  readonly project: string;
  readonly buildId: string;
  readonly code: string | undefined;
  readonly message: string;
}> {}

/** The Cloud accepted the build, but no host applied the new generation. */
export class ApplyFailed extends Data.TaggedError("SproutboatApplyFailed")<{
  readonly project: string;
  readonly state: string | undefined;
  readonly message: string;
}> {}

/** A build or an apply did not finish in time. */
export class DeployTimeout extends Data.TaggedError("SproutboatDeployTimeout")<{
  readonly project: string;
  readonly message: string;
}> {}

/** The app stayed after a delete, so a replacement or a redeploy of the same name would meet it. */
export class DeleteTimeout extends Data.TaggedError("SproutboatDeleteTimeout")<{
  readonly project: string;
  readonly message: string;
}> {}

/**
 * The key belongs to another team than the one this stack deployed with (or
 * than `SPROUTBOAT_TEAM` names). Next to nothing is touched: the app in the
 * other team, and the app in this team that this stack never created, are both
 * left as they are.
 */
export class WrongTeam extends Data.TaggedError("SproutboatWrongTeam")<{
  readonly message: string;
  readonly project: string | undefined;
  /** The team the operation expected: the app's, or `SPROUTBOAT_TEAM`'s slug. */
  readonly expected: string;
  /** The team the key belongs to. */
  readonly actual: string;
}> {}

/** The team used its builds for the day (429 `quota-builds`). Retrying before `retryAfterSeconds` has passed fails the same way. */
export class BuildQuotaExceeded extends Data.TaggedError("SproutboatBuildQuotaExceeded")<{
  readonly project: string;
  readonly limit: number | undefined;
  readonly used: number | undefined;
  readonly retryAfterSeconds: number | undefined;
  readonly message: string;
}> {}

/** The team has as many apps as its plan allows (403 `quota-apps`). */
export class AppQuotaExceeded extends Data.TaggedError("SproutboatAppQuotaExceeded")<{
  readonly project: string;
  readonly limit: number | undefined;
  readonly used: number | undefined;
  readonly message: string;
}> {}

export interface Module {
  readonly name: string;
  readonly type: "esm" | "cjs" | "text" | "sourcemap";
  readonly bytes: Uint8Array;
}

export interface BundleMetadata {
  readonly main_module: string;
  readonly compatibility_date: string;
  readonly compatibility_flags: string[];
  readonly bindings: WireBinding[];
  readonly migrations?: { new_tag: string; new_sqlite_classes: string[] };
  readonly triggers?: { crons: string[] };
}

export interface DeployInput {
  readonly project: string;
  readonly host: string;
  readonly modules: readonly Module[];
  readonly metadata: BundleMetadata;
  readonly client: { readonly name: string; readonly version?: string };
  readonly buildTimeout?: Duration.Input;
  readonly applyTimeout?: Duration.Input;
}

export interface DeployResult {
  readonly appId: string | undefined;
  readonly generation: number;
  readonly cached: boolean;
  /** The app as the host reported it once it applied the generation, with its routes. */
  readonly app: Sproutboat.App;
}

const sha256 = (bytes: Uint8Array) =>
  Effect.sync(() => createHash("sha256").update(bytes).digest("hex"));

const TERMINAL_BUILD_STATES = ["ready", "failed", "canceled"];

/**
 * The `{ reason, limit, used, retry_after_s }` of a Sproutboat quota refusal,
 * or `undefined` for any other body.
 *
 * This reads a status error's body because the SDK has no typed errors for the
 * quota refusals yet. The Typed Error Doctrine's fix is a distilled patch
 * (`patches/createBuild.json`: `QuotaBuildsExceeded` for the 429
 * `reason: quota-builds`, `QuotaAppsExceeded` for the 403 `quota-apps`), which
 * needs an upstream distilled release before this package can pin it. Until
 * then the check stays here, and the provider errors it raises are typed.
 */
const quotaOf = (body: unknown) => {
  if (typeof body !== "object" || body === null) return undefined;
  const fields = body as Record<string, unknown>;
  const reason = fields.reason;
  if (typeof reason !== "string" || !reason.startsWith("quota-")) return undefined;
  const num = (value: unknown) => (typeof value === "number" ? value : undefined);
  return {
    reason,
    limit: num(fields.limit),
    used: num(fields.used),
    retryAfterSeconds: num(fields.retry_after_s),
    message: typeof fields.error === "string" ? fields.error : undefined,
  };
};

const sinceMs = (timestamp: string | null | undefined) => {
  const parsed = timestamp === undefined || timestamp === null ? Number.NaN : Date.parse(timestamp);
  return Number.isNaN(parsed) ? undefined : parsed;
};

/**
 * Wait until a host applied `generation` of the app (or a later one). A write
 * to an app, a build or a secret change, returns the generation it wrote, and
 * the change is not live before a host applied it.
 *
 * The apply row carries no generation for a failure, and the Cloud retries a
 * `failed` apply on its own (it always schedules the next attempt, after a
 * backoff of 30 s, 60 s, ...), so `failed` ends the wait only when it is newer
 * than `since` (when this write finished) and either no retry is scheduled or
 * the second attempt failed as well. Anything else keeps polling until the
 * timeout, which then reports the last error.
 * `fenced` always ends the wait.
 */
export const waitUntilApplied = Effect.fn(function* (input: {
  readonly project: string;
  readonly generation: number;
  /** When the write that made `generation` finished (the build's `finished_at`). */
  readonly since?: string | null | undefined;
  readonly timeout?: Duration.Input | undefined;
}) {
  const getApp = yield* Sproutboat.getApp;
  const since = sinceMs(input.since);
  let lastError: string | undefined;
  const app = yield* getApp({ project: input.project }).pipe(
    Effect.tap((a) =>
      Effect.sync(() => {
        if (a.apply?.state === "failed" && a.apply.error) lastError = a.apply.error;
      }),
    ),
    Effect.repeat({
      schedule: Schedule.spaced("2 seconds"),
      until: (a) => {
        const apply = a.apply;
        if (apply?.state === "fenced") return true;
        if (apply?.state === "applied" && (apply.applied_generation ?? -1) >= input.generation) {
          return true;
        }
        if (
          apply?.state === "failed" &&
          since !== undefined &&
          (!apply.next_attempt_at || (apply.attempts ?? 0) >= 2)
        ) {
          const at = sinceMs(apply.updated_at);
          return at !== undefined && at >= since;
        }
        return false;
      },
    }),
    Effect.timeoutOrElse({
      duration: input.timeout ?? "3 minutes",
      orElse: () =>
        Effect.fail(
          new DeployTimeout({
            project: input.project,
            message: `no host applied generation ${input.generation} of ${input.project} in time${
              lastError === undefined ? "" : `; the last apply error was: ${lastError}`
            }`,
          }),
        ),
    }),
  );
  const apply = app.apply;
  if (apply?.state !== "applied" || (apply.applied_generation ?? -1) < input.generation) {
    return yield* new ApplyFailed({
      project: input.project,
      state: apply?.state,
      message: `apply ${apply?.state}: ${apply?.error ?? "unknown"}`,
    });
  }
  return app;
});

/**
 * Start a build. The request is not retried on a transport error or a 5xx,
 * because the Cloud has no idempotency key for `POST /v1/apps/{project}/builds`
 * and a second request that follows a first that landed queues a second build
 * (it supersedes the first and costs one more of the day's builds). A quota
 * refusal fails at once with its numbers; any other 429 (a rate limit, a full
 * queue) is retried a few times.
 */
const startBuild = Effect.fn(function* (request: Sproutboat.CreateBuildRequest) {
  const createBuild = yield* Sproutboat.createBuild;
  return yield* createBuild(request).pipe(
    Effect.retry({
      while: (e) => e._tag === "TooManyRequests" && quotaOf(e.body) === undefined,
      schedule: Schedule.spaced("5 seconds"),
      times: 6,
    }),
    Effect.catchTags({
      TooManyRequests: (e) => {
        const quota = quotaOf(e.body);
        return quota === undefined
          ? Effect.fail(e)
          : Effect.fail(
              new BuildQuotaExceeded({
                project: request.project,
                limit: quota.limit,
                used: quota.used,
                retryAfterSeconds: quota.retryAfterSeconds,
                message: `${quota.message ?? e.message}${
                  quota.retryAfterSeconds === undefined
                    ? ""
                    : ` (the next build slot opens in ${quota.retryAfterSeconds} s)`
                }`,
              }),
            );
      },
      Forbidden: (e) => {
        const quota = quotaOf(e.body);
        return quota?.reason === "quota-apps"
          ? Effect.fail(
              new AppQuotaExceeded({
                project: request.project,
                limit: quota.limit,
                used: quota.used,
                message: quota.message ?? e.message,
              }),
            )
          : Effect.fail(e);
      },
    }),
    // The call reads its retry policy from the fiber that runs it, so the
    // default deploy policy (which waits and resends a POST) is replaced here.
    Sproutboat.Retry.none,
  );
});

/**
 * Upload the modules the team does not have yet, start a `kind: "bundle"`
 * build, wait for it to finish, and wait until a host applied the generation
 * it wrote.
 *
 * `POST /v1/apps/{project}/builds` creates the app when it does not exist and
 * updates it when it does, so this one flow serves a first deploy and every
 * later one. A build of the same modules and metadata answers from the Cloud's
 * cache; the app still gets a new generation.
 */
export const deployBundle = Effect.fn(function* (input: DeployInput) {
  const findMissingSources = yield* Sproutboat.findMissingSources;
  const putSource = yield* Sproutboat.putSource;
  const getBuild = yield* Sproutboat.getBuild;
  const cancelBuild = yield* Sproutboat.cancelBuild;

  const modules = yield* Effect.forEach(input.modules, (module) =>
    sha256(module.bytes).pipe(Effect.map((digest) => ({ ...module, sha256: digest }))),
  );

  // Uploads are content-addressed: only the modules the team has not sent yet.
  const { missing } = yield* findMissingSources({
    sha256: [...new Set(modules.map((m) => m.sha256))],
  });
  for (const module of modules) {
    if (missing.includes(module.sha256)) {
      yield* putSource({ sha256: module.sha256, body: module.bytes });
    }
  }

  const started = yield* startBuild({
    project: input.project,
    kind: "bundle",
    bundle: {
      main_module: input.metadata.main_module,
      modules: modules.map(({ name, type, sha256 }) => ({ name, type, sha256 })),
      metadata: { ...input.metadata },
    },
    build: { v: 1, name: input.project, client: { ...input.client } },
    spec: { hosts_patch: { add: [input.host] } },
  });

  const build = yield* getBuild({ id: started.id }).pipe(
    Effect.repeat({
      schedule: Schedule.spaced("2 seconds"),
      until: (b) => TERMINAL_BUILD_STATES.includes(b.state),
    }),
    Effect.timeoutOrElse({
      duration: input.buildTimeout ?? "15 minutes",
      orElse: () =>
        Effect.gen(function* () {
          // A build that outlived the deploy keeps spending the team's builds
          // and can land a generation after Alchemy reported a failure.
          yield* cancelBuild({ id: started.id }).pipe(Effect.ignore);
          return yield* new DeployTimeout({
            project: input.project,
            message: `build ${started.id} of ${input.project} did not finish in time`,
          });
        }),
    }),
    // Ctrl-C or an engine shutdown: stop the build rather than leave it running.
    Effect.onInterrupt(() => cancelBuild({ id: started.id }).pipe(Effect.ignore)),
  );
  if (build.state !== "ready") {
    return yield* new BuildFailed({
      project: input.project,
      buildId: build.id,
      code: build.error?.code,
      message: build.error?.message ?? `build ${build.state}`,
    });
  }
  // A ready build always wrote a generation. Without one there is nothing to
  // wait for, and guessing 0 would let any applied row end the wait.
  const generation = build.record_generation;
  if (generation === null || generation === undefined) {
    return yield* new BuildFailed({
      project: input.project,
      buildId: build.id,
      code: "no-generation",
      message: `build ${build.id} is ready but reports no generation of ${input.project}`,
    });
  }

  const app = yield* waitUntilApplied({
    project: input.project,
    generation,
    since: build.finished_at,
    timeout: input.applyTimeout,
  });
  return {
    appId: app.app_id,
    generation,
    cached: started.cached === true,
    app,
  } satisfies DeployResult;
});
