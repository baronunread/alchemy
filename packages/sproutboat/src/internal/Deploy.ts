import { createHash } from "node:crypto";
import * as Sproutboat from "@distilled.cloud/sproutboat";
import { Retry as SproutboatRetry } from "@distilled.cloud/sproutboat/Retry";
import * as DeployRetry from "alchemy/DeployRetry";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import {
  AppQuotaExceeded,
  ApplyFailed,
  BuildFailed,
  BuildQuotaExceeded,
  DeployTimeout,
  UploadQuotaExceeded,
} from "../Errors.ts";
import type { WireBinding } from "../Metadata.ts";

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
  readonly queue_consumers?: Array<Record<string, unknown>>;
}

export interface DeployInput {
  readonly project: string;
  readonly host: string;
  readonly modules: readonly Module[];
  readonly metadata: BundleMetadata;
  readonly client: { readonly name: string; readonly version?: string };
  /**
   * The app's `required_secrets` list to state on the build. The Cloud clears
   * the app's list when a build's spec omits it, so the provider passes the
   * live app's observed list (empty for a new app).
   */
  readonly requiredSecrets?: readonly string[] | undefined;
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
 * The 403 `quota-apps`, the 429 `quota-builds`, the 429 `team-hourly-limit`
 * and the 429 `quota-upload` are the SDK's own `QuotaApps`, `QuotaBuilds`,
 * `TeamHourlyLimit` and `QuotaUpload`; the
 * numbers of each come from the error's body. An upload refusal names what the
 * team used `used_mb` (MiB, as its `limit` is); the others name it `used`.
 *
 * @internal
 */
export const quotaOf = (body: unknown) => {
  if (typeof body !== "object" || body === null) return undefined;
  const fields = body as Record<string, unknown>;
  const reason = fields.reason;
  if (
    typeof reason !== "string" ||
    !(reason.startsWith("quota-") || reason === "team-hourly-limit")
  ) {
    return undefined;
  }
  const num = (value: unknown) => (typeof value === "number" ? value : undefined);
  return {
    reason,
    limit: num(fields.limit),
    used: num(fields.used) ?? num(fields.used_mb),
    retryAfterSeconds: num(fields.retry_after_s),
    message: typeof fields.error === "string" ? fields.error : undefined,
  };
};

/** The provider's `BuildQuotaExceeded` for an SDK quota error, with its body's numbers. */
const buildQuotaExceeded = (
  project: string,
  error: { readonly message: string; readonly body?: unknown },
) => {
  const quota = quotaOf(error.body);
  return new BuildQuotaExceeded({
    project,
    limit: quota?.limit,
    used: quota?.used,
    retryAfterSeconds: quota?.retryAfterSeconds,
    message: `${quota?.message ?? error.message}${
      quota?.retryAfterSeconds === undefined
        ? ""
        : ` (the next build slot opens in ${quota.retryAfterSeconds} s)`
    }`,
  });
};

/**
 * The deploy retry policy without the upload budget: `quota-upload` is a
 * rolling 24-hour limit, so waiting out a few retries cannot clear it.
 */
const uploadRetry: DeployRetry.Factory = (lastError) => {
  const deploy = DeployRetry.policy(lastError);
  return {
    ...deploy,
    while: (error) =>
      !(error instanceof Sproutboat.QuotaUpload) && (deploy.while?.(error) ?? false),
  };
};

/** The app's `required_secrets` list as `getApp` reports it, or null/undefined when unreadable. */
export const requiredSecretsOf = (app: unknown): readonly string[] | null | undefined => {
  if (typeof app !== "object" || app === null) return undefined;
  const value = (app as { required_secrets?: unknown }).required_secrets;
  if (value === null) return null;
  if (!Array.isArray(value)) return undefined;
  return value.filter((name): name is string => typeof name === "string");
};

/**
 * Print what Sproutboat Cloud warned about when it accepted a build: today
 * `reused-name-storage`, which says the build reattaches the storage a deleted
 * app of the same team and name left behind. The Cloud's text is printed as it
 * is, because it is written for the person deploying.
 */
const logCloudWarnings = (
  project: string,
  warnings: ReadonlyArray<{ readonly code: string; readonly message: string }> | undefined,
) =>
  Effect.forEach(
    warnings ?? [],
    (warning) =>
      Effect.logWarning(`Sproutboat Cloud, app "${project}" (${warning.code}): ${warning.message}`),
    { discard: true },
  );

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
    // A rate limit, the team's queue, the platform queue, or a 429 the spec does not type is retried a few times. The
    // two build quotas, `QuotaBuilds` (24 hours) and `TeamHourlyLimit` (one hour), are not: retrying cannot clear them.
    Effect.retry({
      while: (e) =>
        e._tag === "KeyRateLimited" ||
        e._tag === "TeamQueueFull" ||
        e._tag === "QueueFull" ||
        e._tag === "TooManyRequests",
      schedule: Schedule.spaced("5 seconds"),
      times: 6,
    }),
    Effect.catchTags({
      QuotaBuilds: (e) => Effect.fail(buildQuotaExceeded(request.project, e)),
      TeamHourlyLimit: (e) => Effect.fail(buildQuotaExceeded(request.project, e)),
      QuotaApps: (e) => {
        const quota = quotaOf(e.body);
        return Effect.fail(
          new AppQuotaExceeded({
            project: request.project,
            limit: quota?.limit,
            used: quota?.used,
            message: quota?.message ?? e.message,
          }),
        );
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
      yield* putSource({ sha256: module.sha256, body: module.bytes }).pipe(
        Effect.catchTag("QuotaUpload", (e) => {
          const quota = quotaOf(e.body);
          return Effect.fail(
            new UploadQuotaExceeded({
              project: input.project,
              limit: quota?.limit,
              used: quota?.used,
              retryAfterSeconds: quota?.retryAfterSeconds,
              message: quota?.message ?? e.message,
            }),
          );
        }),
        Effect.provideService(SproutboatRetry, uploadRetry),
      );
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
    // `required_secrets` is stated on every build: a spec without it clears the app's list.
    spec: {
      hosts_patch: { add: [input.host] },
      required_secrets: [...(input.requiredSecrets ?? [])],
    },
  });

  // Said now, before the wait for the build, so it is read while the deploy runs.
  yield* logCloudWarnings(input.project, started.warnings);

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
    // A failed poll, Ctrl-C or an engine shutdown: stop the build rather than leave it running.
    Effect.tapError(() => cancelBuild({ id: started.id }).pipe(Effect.ignore)),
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
