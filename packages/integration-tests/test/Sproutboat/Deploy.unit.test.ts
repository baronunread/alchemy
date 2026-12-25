import { quotaOf } from "@alchemy.run/sproutboat/internal/Deploy";
import { describe, expect, it } from "@alchemy.run/test";

describe("quotaOf", { tags: ["unit", "provider:sproutboat"] }, () => {
  it("reads the numbers of an upload refusal, which names what the team used `used_mb`", () => {
    // The body of the Cloud's 429 `quota-upload`: `limit` and `used_mb` are both MiB.
    expect(
      quotaOf({
        error: "Free alpha limit: 100 MiB of new source bytes per 24 hours",
        reason: "quota-upload",
        key: "source_mb_per_day",
        limit: 100,
        used_mb: 97,
        retry_after_s: 3600,
      }),
    ).toEqual({
      reason: "quota-upload",
      limit: 100,
      used: 97,
      retryAfterSeconds: 3600,
      message: "Free alpha limit: 100 MiB of new source bytes per 24 hours",
    });
  });

  it("reads the numbers of the other quota refusals, which name it `used`", () => {
    expect(
      quotaOf({ error: "too many apps", reason: "quota-apps", limit: 3, used: 3 }),
    ).toMatchObject({ reason: "quota-apps", limit: 3, used: 3 });
    expect(
      quotaOf({
        error: "builds",
        reason: "team-hourly-limit",
        limit: 20,
        used: 20,
        retry_after_s: 60,
      }),
    ).toMatchObject({ reason: "team-hourly-limit", limit: 20, used: 20, retryAfterSeconds: 60 });
  });

  it("answers nothing for a body that is not a quota refusal", () => {
    expect(quotaOf({ reason: "busy" })).toBeUndefined();
    expect(quotaOf("nope")).toBeUndefined();
    expect(quotaOf(null)).toBeUndefined();
  });
});
