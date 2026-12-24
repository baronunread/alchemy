import type { ScratchStack } from "@alchemy.run/test/Alchemy";
import * as Api from "@distilled.cloud/sproutboat";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";

/**
 * The live suite deploys to Sproutboat Cloud, writes to a real team and spends
 * its build quota, so it runs only when the environment names a **test team**.
 * Credentials come from the environment and nowhere else: an Alchemy profile
 * is never read, and `SPROUTBOAT_TEAM` pins the team the key must belong to, so
 * a staging or production key cannot run the suite by accident.
 *
 * | Variable | Required | Meaning |
 * | --- | --- | --- |
 * | `SPROUTBOAT_API_KEY` | yes | Team API key (Deploy preset). `SPROUTBOAT_API_TOKEN` and `SPROUTBOAT_TOKEN` are accepted too. |
 * | `SPROUTBOAT_TEAM` | yes | The team slug the key must belong to; the suite fails before touching anything else. |
 * | `SPROUTBOAT_BASE_URL` | no | API endpoint. Defaults to `https://dash.sproutboat.com`; `SPROUTBOAT_API_URL` is accepted too. |
 * | `SPROUTBOAT_APP_DOMAIN` | no | The domain the Cloud serves apps under. Defaults to `sproutboat.app`. |
 * | `SPROUTBOAT_TEST_HOURLY_LIMIT` | no | `1` runs the hourly build limit case. It needs a test team whose operator set `builds_per_hour` to 0 (`ops-cli quota-set <team> --builds-per-hour 0`); every other live case fails on that team, so run the case alone (`-t "hourly build limit"`). |
 * | `SPROUTBOAT_TEST_RUN` | no | Suffix for app names. Set it to a per-run identifier (the CI job id, never a random value) to run two copies of the suite at once; without it the app names follow the test stage, so a rerun reuses and cleans the same apps. |
 *
 * The suite is about 13 builds: keep the team's build quota in mind
 * (`GET /v1/limits` reports `builds_24h`, a rolling 24-hour window). Run it one
 * case at a time: `pnpm test:integration test/Sproutboat --concurrency 1 --sequential --retry 0`.
 */
const apiKey =
  process.env.SPROUTBOAT_API_KEY ??
  process.env.SPROUTBOAT_API_TOKEN ??
  process.env.SPROUTBOAT_TOKEN;

export const testTeam = process.env.SPROUTBOAT_TEAM;

/** `true` when the environment names a key and a test team; the live tests skip otherwise. */
export const fromEnv = apiKey !== undefined && testTeam !== undefined;

/** `true` when `SPROUTBOAT_TEST_HOURLY_LIMIT=1`: the test team's hourly build limit is 0. */
export const hourlyLimitTeam = fromEnv && process.env.SPROUTBOAT_TEST_HOURLY_LIMIT === "1";

/** The domain the Cloud serves apps under (`SPROUTBOAT_APP_DOMAIN`, default `sproutboat.app`). */
export const appDomain = process.env.SPROUTBOAT_APP_DOMAIN ?? "sproutboat.app";

export class WrongTestTeam extends Data.TaggedError("WrongTestTeam")<{
  readonly expected: string;
  readonly actual: string;
}> {
  override get message() {
    return `SPROUTBOAT_TEAM says '${this.expected}', but the API key belongs to '${this.actual}'. The live suite only deploys to its own test team.`;
  }
}

/**
 * Read the key's team from the Cloud and refuse to run when it is not
 * `SPROUTBOAT_TEAM`. Runs before a test creates anything.
 */
export const assertTestTeam = Effect.gen(function* () {
  const getWhoami = yield* Api.getWhoami;
  const whoami = yield* getWhoami({});
  const actual = whoami.organization_slug ?? whoami.organization;
  if (actual !== testTeam) {
    return yield* new WrongTestTeam({ expected: testTeam ?? "(unset)", actual });
  }
  return whoami;
});

const MAX_SUFFIX = 24;

/**
 * The `alchemy-live-` namespace every app this suite creates lives in, so a
 * person can find and delete what a killed run left behind. The suffix is the
 * test stage (deterministic, so a rerun adopts and cleans its own apps), or
 * `SPROUTBOAT_TEST_RUN` for a unique one.
 */
export const appName = (stack: { readonly stage: string }, slug: string) => {
  const suffix = (process.env.SPROUTBOAT_TEST_RUN ?? stack.stage)
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, MAX_SUFFIX);
  return `alchemy-live-${suffix}-${slug}`;
};

/** The URL an app in the test team must answer at: `<app>.<team>.<domain>`. */
export const appUrl = (name: string) => {
  if (testTeam === undefined) {
    throw new Error("SPROUTBOAT_TEAM must be set to build an app URL");
  }
  return `https://${name}.${testTeam}.${appDomain}`;
};

/**
 * The app one live test creates: a unique `alchemy-live-*` name, deleted in a
 * `finally` path whatever the body does, and again at the start so a previous
 * interrupted run does not meet the new one.
 */
export const liveApp = (stack: ScratchStack, slug: string) => {
  const name = appName(stack, slug);
  return {
    name,
    run: <A, E, R>(body: Effect.Effect<A, E, R>) =>
      Effect.gen(function* () {
        yield* assertTestTeam;
        yield* stack.destroy();
        return yield* body.pipe(Effect.ensuring(stack.destroy().pipe(Effect.orDie)));
      }),
  };
};
