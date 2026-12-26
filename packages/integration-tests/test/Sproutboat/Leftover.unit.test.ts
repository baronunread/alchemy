import { leftoverStorageWarning, nameOriginOf } from "@alchemy.run/sproutboat/internal/Leftover";
import { describe, expect, it } from "@alchemy.run/test";

// What a destroyed app says it leaves behind. These are pure functions of what the Cloud reported about the app before the
// delete (its bindings) and what the stack declared (the app's name): no Cloud is involved.
describe("leftoverStorageWarning", { tags: ["unit", "provider:sproutboat"] }, () => {
  const bindings = [
    { kind: "kv", name: "Sessions" },
    { kind: "do", name: "Counter" },
    { kind: "secret", name: "TOKEN" },
    { kind: "service", name: "Other" },
  ];

  it("names the app, its stores and what a redeploy of a fixed name finds", () => {
    expect(leftoverStorageWarning({ project: "my-api", name: "fixed", bindings })).toBe(
      `App "my-api" is deleted. Its data stays on Sproutboat Cloud (KV Sessions, Durable Objects Counter): there is no API to delete it. An app deployed as "my-api" on this team reads it again. It counts toward the team's storage limit.`,
    );
  });

  it("says a generated name starts empty, not that the data comes back", () => {
    expect(
      leftoverStorageWarning({
        project: "my-stack-api-x7k2",
        name: "generated",
        bindings: [{ kind: "d1", name: "DB" }],
      }),
    ).toBe(
      `App "my-stack-api-x7k2" is deleted. Its data stays on Sproutboat Cloud (D1 DB): there is no API to delete it. The name was generated, so a new deploy of this stack makes another app and starts empty. It counts toward the team's storage limit.`,
    );
  });

  it("says nothing about reuse when the name's origin is not known", () => {
    const warning = leftoverStorageWarning({
      project: "my-api",
      name: "unknown",
      bindings: [{ kind: "r2", name: "Uploads" }],
    });
    expect(warning).toBe(
      `App "my-api" is deleted. Its data stays on Sproutboat Cloud (R2 Uploads): there is no API to delete it. It counts toward the team's storage limit.`,
    );
  });

  it("says nothing for an app with no stored data, which leaves nothing behind", () => {
    expect(
      leftoverStorageWarning({
        project: "my-api",
        name: "fixed",
        bindings: [
          { kind: "secret", name: "TOKEN" },
          { kind: "service", name: "Other" },
        ],
      }),
    ).toBeUndefined();
    expect(
      leftoverStorageWarning({ project: "my-api", name: "fixed", bindings: [] }),
    ).toBeUndefined();
  });

  it("does not claim data when the Cloud did not report the app's bindings", () => {
    expect(leftoverStorageWarning({ project: "my-api", name: "fixed", bindings: undefined })).toBe(
      `App "my-api" is deleted. If it had KV, D1, R2, queue or Durable Object data, that data stays on Sproutboat Cloud: there is no API to delete it. An app deployed as "my-api" on this team reads it again. It counts toward the team's storage limit.`,
    );
  });

  it("lists a queue and repeated bindings once each", () => {
    expect(
      leftoverStorageWarning({
        project: "my-api",
        name: "fixed",
        bindings: [
          { kind: "queue", name: "Jobs" },
          { kind: "queue", name: "Jobs" },
        ],
      }),
    ).toContain("(Queue Jobs)");
  });
});

describe("nameOriginOf", { tags: ["unit", "provider:sproutboat"] }, () => {
  it("tells a given name from a generated one", () => {
    expect(nameOriginOf({ main: "./a.ts", name: "my-api" }, "my-api")).toBe("fixed");
    expect(nameOriginOf({ main: "./a.ts" }, "my-stack-api-x7k2")).toBe("generated");
  });

  it("does not guess for an account-wide teardown, which hands over attributes", () => {
    expect(nameOriginOf({ workerName: "my-api", teamId: "t" }, "my-api")).toBe("unknown");
    expect(nameOriginOf(undefined, "my-api")).toBe("unknown");
    expect(nameOriginOf({ name: "other" }, "my-api")).toBe("unknown");
  });
});
