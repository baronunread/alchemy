import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Sproutboat from "@alchemy.run/sproutboat";
import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Api from "@distilled.cloud/sproutboat";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import type * as Exit from "effect/Exit";
import * as Redacted from "effect/Redacted";
import * as path from "pathe";
import { appDomain, fromEnv, liveApp } from "./Env.ts";
import { fetchUntil } from "./Http.ts";

const { test } = Test.make({ providers: Sproutboat.providers() });

const main = path.resolve(import.meta.dirname, "fixtures/echo.ts");
const tags = ["provider:sproutboat", "provider:sproutboat:worker", "live"];

// Credentials come from the environment only (see Env.ts); without them the
// suite skips instead of falling back to a profile.
const live = test.provider.skipIf(!fromEnv);

const appUrl = new RegExp(`^https://[a-z0-9-]+\\.${appDomain.replaceAll(".", "\\.")}$`);

const generationOf = (project: string) =>
  Api.getApp({ project }).pipe(Effect.map((app) => app.record_generation));

// A build takes 20 to 40 s, so each live case holds at most three of them.
live(
  "create, redeploy and update a Worker with vars and a secret",
  (stack) =>
    Effect.gen(function* () {
      const app = liveApp(stack, "echo");
      yield* app.run(
        Effect.gen(function* () {
          yield* stack.destroy();

          const deploy = (props: { greeting: string; token: string }) =>
            stack.deploy(
              Cloudflare.Worker("Echo", {
                main,
                name: app.name,
                env: {
                  GREETING: props.greeting,
                  CONFIG: { nested: { value: "ok" }, count: 7 },
                  TOKEN: Redacted.make(props.token),
                },
              }),
            );

          const created = yield* deploy({ greeting: "hello", token: "s3cret-value" });
          expect(created.url).toMatch(appUrl);
          expect(created.workerName).toEqual(app.name);

          const body = yield* fetchUntil(created.url!, (text) => text.includes('"hello"'));
          expect(JSON.parse(body)).toEqual({
            greeting: "hello",
            tokenLength: 12,
            config: { nested: { value: "ok" }, count: 7 },
          });

          const deployed = yield* Api.getApp({ project: created.workerName });
          expect(deployed.apply?.state).toEqual("applied");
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
        }),
      );
    }),
  { timeout: 120_000, tags },
);

live(
  "a secret that leaves env is removed, an unsupported setting is refused, and delete waits",
  (stack) =>
    Effect.gen(function* () {
      const app = liveApp(stack, "echo-secret");
      yield* app.run(
        Effect.gen(function* () {
          yield* stack.destroy();

          const worker = (props: { token?: string; observability?: boolean }) =>
            Cloudflare.Worker("EchoSecret", {
              main,
              name: app.name,
              env: {
                GREETING: "hello",
                CONFIG: { nested: { value: "ok" }, count: 7 },
                ...(props.token === undefined ? {} : { TOKEN: Redacted.make(props.token) }),
              },
              ...(props.observability ? { observability: { enabled: true } } : {}),
            });

          const created = yield* stack.deploy(worker({ token: "s3cret-value" }));
          yield* fetchUntil(created.url!, (text) => text.includes('"tokenLength":12'));

          // A secret that leaves `env` leaves the app. The provider deletes it
          // before the build, because the Cloud a build activates is what the
          // runtime applies.
          yield* stack.deploy(worker({}));
          const remaining = yield* Api.listSecrets({ project: created.workerName });
          expect(remaining.secrets).not.toContain("TOKEN");
          const withoutToken = yield* fetchUntil(created.url!, (text) =>
            text.includes('"tokenLength":null'),
          );
          expect(JSON.parse(withoutToken).tokenLength).toBeNull();

          // A setting Sproutboat Cloud has no equivalent for is refused on a
          // deployed Worker; it is not planned as "no changes" and dropped.
          const refused = yield* stack.deploy(worker({ observability: true })).pipe(Effect.exit);
          expect(refused._tag).toEqual("Failure");
          const message = Cause.pretty((refused as Exit.Failure<unknown, unknown>).cause);
          expect(message).toContain("SproutboatUnsupportedWorkerConfig");
          expect(message).toContain("observability");
        }),
      );

      // Delete returns once the app is gone (the `finally` path above deleted
      // it, and destroy is idempotent).
      const gone = yield* Api.getApp({ project: app.name }).pipe(Effect.flip);
      expect(gone._tag).toEqual("NotFound");
    }),
  { timeout: 120_000, tags },
);

live(
  "an explicit name that is not a Sproutboat app name is refused",
  (stack) =>
    Effect.gen(function* () {
      const app = liveApp(stack, "bad-name");
      yield* app.run(
        Effect.gen(function* () {
          yield* stack.destroy();
          const exit = yield* stack
            .deploy(Cloudflare.Worker("BadName", { main, name: "Not_A_Valid_Name" }))
            .pipe(Effect.exit);
          expect(exit._tag).toEqual("Failure");
          expect(Cause.pretty((exit as Exit.Failure<unknown, unknown>).cause)).toContain(
            "SproutboatUnsupportedWorkerConfig",
          );
        }),
      );

      // Nothing was created: the stack has no app to delete.
      expect((yield* Api.getApp({ project: app.name }).pipe(Effect.flip))._tag).toEqual("NotFound");
    }),
  { timeout: 120_000, tags },
);
