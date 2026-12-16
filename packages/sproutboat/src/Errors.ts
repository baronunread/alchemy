import * as Data from "effect/Data";

/**
 * The errors a Sproutboat deploy can fail with, next to the ones the SDK
 * raises. They are tagged so a stack can catch one by name, and exported from
 * the package root so the docs and a reader of a failure can find them.
 */

/**
 * A Worker setting Sproutboat Cloud has no equivalent for. The deploy refuses
 * instead of dropping the setting silently, so what runs is what the stack
 * says.
 */
export class UnsupportedWorkerConfig extends Data.TaggedError("SproutboatUnsupportedWorkerConfig")<{
  readonly message: string;
}> {}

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

/**
 * The app on this team with this name is not the one this stack recorded: it
 * was deleted and created again out of band, so its app id differs from the
 * recorded one. Refusing before building keeps its code, secrets and data
 * untouched.
 */
export class NotRecordedApp extends Data.TaggedError("SproutboatNotRecordedApp")<{
  readonly message: string;
  readonly project: string;
  /** The app id this stack recorded. */
  readonly expected: string | undefined;
  /** The app id the team has now. */
  readonly actual: string | undefined;
}> {}

/**
 * The team used its build quota: the rolling 24-hour `quota-builds` limit or
 * the hourly `team-hourly-limit`. Retrying before `retryAfterSeconds` has
 * passed fails the same way.
 */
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
