import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Sproutboat from "@alchemy.run/sproutboat";
import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Api from "@distilled.cloud/sproutboat";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import type * as Exit from "effect/Exit";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as path from "pathe";
import { fetchUntil } from "./Http.ts";

const { test } = Test.make({ providers: Sproutboat.providers() });

const main = path.resolve(import.meta.dirname, "fixtures/echo.ts");
const tags = ["provider:sproutboat", "provider:sproutboat:worker", "live"];

const waitUntilGone = (project: string) =>
  Api.getApp({ project }).pipe(
    Effect.as("found" as const),
    Effect.catchTag("NotFound", () => Effect.succeed("gone" as const)),
    Effect.repeat({
      schedule: Schedule.spaced("1 second"),
      until: (status) => status === "gone",
      times: 30,
    }),
  );

const generationOf = (project: string) =>
  Api.getApp({ project }).pipe(Effect.map((app) => app.record_generation));

test.provider(
  "create, update, redeploy and delete a Worker with vars and a secret",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();

      const deploy = (props: { greeting: string; token?: string }) =>
        stack.deploy(
          Cloudflare.Worker("Echo", {
            main,
            env: {
              GREETING: props.greeting,
              CONFIG: { nested: { value: "ok" }, count: 7 },
              ...(props.token === undefined ? {} : { TOKEN: Redacted.make(props.token) }),
            },
          }),
        );

      const created = yield* deploy({ greeting: "hello", token: "s3cret-value" });
      expect(created.url).toMatch(/^https:\/\/.+\.sproutboat\.app$/);
      expect(created.workerName).toEqual(expect.any(String));

      const body = yield* fetchUntil(created.url!, (text) => text.includes('"hello"'));
      expect(JSON.parse(body)).toEqual({
        greeting: "hello",
        tokenLength: 12,
        config: { nested: { value: "ok" }, count: 7 },
      });

      const app = yield* Api.getApp({ project: created.workerName });
      expect(app.apply?.state).toEqual("applied");
      const secrets = yield* Api.listSecrets({ project: created.workerName });
      expect(secrets.secrets).toContain("TOKEN");

      // Same props: nothing is uploaded, so the app's generation stays.
      const before = yield* generationOf(created.workerName);
      yield* deploy({ greeting: "hello", token: "s3cret-value" });
      expect(yield* generationOf(created.workerName)).toEqual(before);

      // A var and the secret change, the code does not.
      yield* deploy({ greeting: "hello again", token: "another-secret" });
      const updated = yield* fetchUntil(created.url!, (text) => text.includes("hello again"));
      expect(JSON.parse(updated)).toMatchObject({ greeting: "hello again", tokenLength: 14 });

      // A secret that leaves `env` leaves the app.
      yield* deploy({ greeting: "hello again" });
      const remaining = yield* Api.listSecrets({ project: created.workerName });
      expect(remaining.secrets).not.toContain("TOKEN");
      const withoutToken = yield* fetchUntil(created.url!, (text) =>
        text.includes('"tokenLength":null'),
      );
      expect(JSON.parse(withoutToken).tokenLength).toBeNull();

      yield* stack.destroy();
      expect(yield* waitUntilGone(created.workerName)).toEqual("gone");
    }),
  { timeout: 600_000, tags },
);

test.provider(
  "an explicit name that is not a Sproutboat app name is refused",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const exit = yield* stack
        .deploy(Cloudflare.Worker("BadName", { main, name: "Not_A_Valid_Name" }))
        .pipe(Effect.exit);
      expect(exit._tag).toEqual("Failure");
      expect(Cause.pretty((exit as Exit.Failure<unknown, unknown>).cause)).toContain(
        "SproutboatUnsupportedWorkerConfig",
      );
      yield* stack.destroy();
    }),
  { timeout: 120_000, tags },
);
