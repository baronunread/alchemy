import { deployBundle, quotaOf } from "@alchemy.run/sproutboat/internal/Deploy";
import { describe, expect, it } from "@alchemy.run/test";
import { Credentials as SproutboatCredentials } from "@distilled.cloud/sproutboat";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Redacted from "effect/Redacted";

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

const REUSED_NAME_WARNING = {
  code: "reused-name-storage",
  message:
    "The app name my-app has storage left by a deleted app: this build reattaches its KV, D1, R2, queue and Durable Object data.",
};

const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

/**
 * A stand-in for the Cloud, behind `fetch`: it takes a build of `my-app` that needs no upload, finishes it at once,
 * and says the host applied its generation.
 */
const fakeCloud = (warnings: unknown[] | undefined) =>
  (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const { pathname } = new URL(request.url);
    const route = `${request.method} ${pathname}`;
    if (route === "POST /v1/sources/missing") return json({ missing: [] });
    if (route === "POST /v1/apps/my-app/builds") {
      return json({
        id: "build-1",
        project: "my-app",
        state: "queued",
        cached: false,
        ...(warnings === undefined ? {} : { warnings }),
      });
    }
    if (route === "GET /v1/builds/build-1") {
      return json({
        id: "build-1",
        project: "my-app",
        state: "ready",
        record_generation: 1,
        finished_at: "2026-12-26T10:00:00.000Z",
      });
    }
    if (route === "GET /v1/apps/my-app") {
      return json({
        app_id: "app-1",
        project: "my-app",
        record_generation: 1,
        apply: { state: "applied", applied_generation: 1 },
      });
    }
    return new Response(JSON.stringify({ error: `unexpected ${route}` }), { status: 500 });
  }) as typeof globalThis.fetch;

/** `deployBundle` against {@link fakeCloud}, with the warnings it logged. */
const deployAgainstFakeCloud = (warnings: unknown[] | undefined) => {
  const logged: string[] = [];
  const capture = Logger.make(({ logLevel, message }) => {
    if (logLevel === "Warn")
      logged.push(Array.isArray(message) ? message.join(" ") : String(message));
  });
  return deployBundle({
    project: "my-app",
    host: "my-app.team.sproutboat.app",
    modules: [],
    metadata: {
      main_module: "worker.js",
      compatibility_date: "2026-11-18",
      compatibility_flags: [],
      bindings: [],
    },
    client: { name: "test" },
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        FetchHttpClient.layer,
        Logger.layer([capture]),
        Layer.succeed(
          SproutboatCredentials,
          Effect.succeed({
            apiKey: Redacted.make("not-a-key"),
            baseUrl: "http://cloud.invalid",
          }),
        ),
      ),
    ),
    Effect.provideService(FetchHttpClient.Fetch, fakeCloud(warnings)),
    Effect.map((result) => ({ result, logged })),
  );
};

describe("deployBundle", { tags: ["unit", "provider:sproutboat"] }, () => {
  it.effect("prints the reused-name storage warning the Cloud sends with the build", () =>
    Effect.gen(function* () {
      const { result, logged } = yield* deployAgainstFakeCloud([REUSED_NAME_WARNING]);
      expect(result.generation).toBe(1);
      expect(logged).toHaveLength(1);
      expect(logged[0]).toContain("my-app");
      expect(logged[0]).toContain("reused-name-storage");
      expect(logged[0]).toContain(REUSED_NAME_WARNING.message);
    }),
  );

  it.effect("prints nothing when the Cloud has no warning", () =>
    Effect.gen(function* () {
      const none = yield* deployAgainstFakeCloud(undefined);
      expect(none.result.generation).toBe(1);
      expect(none.logged).toEqual([]);
      const empty = yield* deployAgainstFakeCloud([]);
      expect(empty.logged).toEqual([]);
    }),
  );
});
