import {
  buildQuotaExceeded,
  buildSpecOf,
  requiredSecretsOf,
  retriedBuildSubmit,
} from "@alchemy.run/sproutboat/internal/Deploy";
import { isRecorded } from "@alchemy.run/sproutboat/internal/Recorded";
import { describe, expect, it } from "@alchemy.run/test";

describe("startBuild errors and spec", { tags: ["unit", "provider:sproutboat"] }, () => {
  it("maps both build quotas to BuildQuotaExceeded and does not retry them", () => {
    const hourly = buildQuotaExceeded("my-app", {
      message: "Free alpha limit: 20 builds per hour",
      body: {
        error: "Free alpha limit: 20 builds per hour",
        reason: "team-hourly-limit",
        limit: 20,
        used: 20,
        retry_after_s: 60,
      },
    });
    expect(hourly._tag).toEqual("SproutboatBuildQuotaExceeded");
    expect(hourly.limit).toEqual(20);
    expect(hourly.used).toEqual(20);
    expect(hourly.retryAfterSeconds).toEqual(60);
    expect(hourly.message).toContain("the next build slot opens in 60 s");

    const daily = buildQuotaExceeded("my-app", {
      message: "Free alpha limit: 20 builds per 24 hours",
      body: {
        error: "Free alpha limit: 20 builds per 24 hours",
        reason: "quota-builds",
        limit: 20,
        used: 20,
        retry_after_s: 11160,
      },
    });
    expect(daily._tag).toEqual("SproutboatBuildQuotaExceeded");
    expect(daily.limit).toEqual(20);
    expect(daily.retryAfterSeconds).toEqual(11160);

    expect(retriedBuildSubmit({ _tag: "TeamHourlyLimit" })).toBe(false);
    expect(retriedBuildSubmit({ _tag: "QuotaBuilds" })).toBe(false);
    expect(retriedBuildSubmit({ _tag: "KeyRateLimited" })).toBe(true);
    expect(retriedBuildSubmit({ _tag: "TeamQueueFull" })).toBe(true);
    expect(retriedBuildSubmit({ _tag: "QueueFull" })).toBe(true);
    expect(retriedBuildSubmit({ _tag: "TooManyRequests" })).toBe(true);
  });

  it("states required_secrets on every build spec, and reads the observed list", () => {
    expect(
      buildSpecOf({ host: "my-app.team.sproutboat.app", requiredSecrets: ["TOKEN", "KEY"] }),
    ).toEqual({
      hosts_patch: { add: ["my-app.team.sproutboat.app"] },
      required_secrets: ["TOKEN", "KEY"],
    });
    expect(buildSpecOf({ host: "my-app.team.sproutboat.app" })).toEqual({
      hosts_patch: { add: ["my-app.team.sproutboat.app"] },
      required_secrets: [],
    });
    expect(requiredSecretsOf({ required_secrets: ["TOKEN"] })).toEqual(["TOKEN"]);
    expect(requiredSecretsOf({ required_secrets: [] })).toEqual([]);
    expect(requiredSecretsOf({ required_secrets: null })).toBeNull();
    expect(requiredSecretsOf({})).toBeUndefined();
    expect(requiredSecretsOf(undefined)).toBeUndefined();
  });
});

describe("isRecorded", { tags: ["unit", "provider:sproutboat"] }, () => {
  const owner = { id: "team_1" };
  const output = { teamId: "team_1", workerId: "app_1", workerName: "my-app" };

  it("accepts the recorded app id and rejects a same-team app created again", () => {
    expect(isRecorded(output, owner, { app_id: "app_1" })).toBe(true);
    expect(isRecorded(output, owner, { app_id: "app_2" })).toBe(false);
    expect(isRecorded({ ...output, teamId: "team_2" }, owner, { app_id: "app_1" })).toBe(false);
  });

  it("accepts a lookup row whose workerId is the app name and an app without an id", () => {
    expect(
      isRecorded({ teamId: "team_1", workerId: "my-app", workerName: "my-app" }, owner, {
        app_id: "app_2",
      }),
    ).toBe(true);
    expect(isRecorded(output, owner, {})).toBe(true);
  });
});
