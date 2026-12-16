import * as Sproutboat from "@alchemy.run/sproutboat";
import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Api from "@distilled.cloud/sproutboat";
import { isActionState, State } from "alchemy/State/State";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import type * as Exit from "effect/Exit";
import * as Redacted from "effect/Redacted";
import * as path from "pathe";
import { appUrl, fromEnv, liveApp } from "./Env.ts";
import { fetchUntil } from "./Http.ts";

const { test } = Test.make({ providers: Sproutboat.providers() });

const main = path.resolve(import.meta.dirname, "fixtures/echo.ts");
const tags = ["provider:sproutboat", "provider:sproutboat:worker", "live"];

// Credentials come from the environment only (see Env.ts); without them the
// suite skips instead of falling back to a profile.
const live = test.provider.skipIf(!fromEnv);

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

          const worker = (props: { greeting: string; token: string }) =>
            Sproutboat.Worker("Echo", {
              main,
              name: app.name,
              crons: ["0 0 * * *"],
              env: {
                GREETING: props.greeting,
                CONFIG: { nested: { value: "ok" }, count: 7 },
                TOKEN: Redacted.make(props.token),
              },
            });
          const deploy = (props: { greeting: string; token: string }) =>
            stack.deploy(worker(props));

          const created = yield* deploy({ greeting: "hello", token: "s3cret-value" });
          expect(created.url).toEqual(appUrl(app.name));
          expect(created.workerName).toEqual(app.name);
          // Cron triggers travel in the upload's `triggers` and come back on
          // the app and in state.
          expect(created.crons).toEqual(["0 0 * * *"]);

          const body = yield* fetchUntil(created.url!, (text) => text.includes('"hello"'));
          expect(JSON.parse(body)).toEqual({
            greeting: "hello",
            tokenLength: 12,
            config: { nested: { value: "ok" }, count: 7 },
          });

          const deployed = yield* Api.getApp({ project: created.workerName });
          expect(deployed.apply?.state).toEqual("applied");
          expect(deployed.spec?.crons).toEqual(["0 0 * * *"]);
          const secrets = yield* Api.listSecrets({ project: created.workerName });
          expect(secrets.secrets).toContain("TOKEN");

          // Same props: nothing is uploaded, so the app's generation stays and
          // the plan says the Worker is unchanged.
          const before = yield* generationOf(created.workerName);
          const unchanged = yield* stack.plan(worker({ greeting: "hello", token: "s3cret-value" }));
          expect(unchanged.resources.Echo?.action).toEqual("noop");
          yield* deploy({ greeting: "hello", token: "s3cret-value" });
          expect(yield* generationOf(created.workerName)).toEqual(before);

          // A new `name` is a replacement, planned before anything is built.
          const renamed = yield* stack.plan(
            Sproutboat.Worker("Echo", {
              main,
              name: `${app.name}-next`,
              crons: ["0 0 * * *"],
              env: { GREETING: "hello", TOKEN: Redacted.make("s3cret-value") },
            }),
          );
          expect(renamed.resources.Echo?.action).toEqual("replace");

          // A var and the secret change, the code does not.
          yield* deploy({ greeting: "hello again", token: "another-secret" });
          const updated = yield* fetchUntil(created.url!, (text) => text.includes("hello again"));
          expect(JSON.parse(updated)).toMatchObject({ greeting: "hello again", tokenLength: 14 });
        }),
      );
    }),
  { timeout: 240_000, tags, retry: 0 },
);

live(
  "a secret that leaves env is removed, an unsupported setting is refused, and delete waits",
  (stack) =>
    Effect.gen(function* () {
      const app = liveApp(stack, "echo-secret");
      yield* app.run(
        Effect.gen(function* () {
          yield* stack.destroy();

          const worker = (props: {
            token?: string;
            observability?: boolean;
            refusedFlag?: boolean;
          }) =>
            Sproutboat.Worker("EchoSecret", {
              main,
              name: app.name,
              // A flag the Cloud refuses at the door: the build never starts.
              ...(props.refusedFlag ? { compatibility: { flags: ["not_a_cloud_flag"] } } : {}),
              env: {
                GREETING: "hello",
                CONFIG: { nested: { value: "ok" }, count: 7 },
                ...(props.token === undefined ? {} : { TOKEN: Redacted.make(props.token) }),
              },
              // `observability` is a prop of Cloudflare's Worker, not of Sproutboat's: a stack that passes it anyway is refused.
              ...(props.observability ? ({ observability: { enabled: true } } as object) : {}),
            });

          const created = yield* stack.deploy(worker({ token: "s3cret-value" }));
          yield* fetchUntil(created.url!, (text) => text.includes('"tokenLength":12'));

          // A deploy that drops the secret and is refused by the Cloud leaves the secret where it was.
          const failed = yield* stack.deploy(worker({ refusedFlag: true })).pipe(Effect.exit);
          expect(failed._tag).toEqual("Failure");
          expect((yield* Api.listSecrets({ project: created.workerName })).secrets).toContain(
            "TOKEN",
          );
          yield* fetchUntil(created.url!, (text) => text.includes('"tokenLength":12'));

          // A secret that leaves `env` leaves the app, after the build that drops it succeeded. The Cloud
          // snapshots secrets when a build is activated, so the same bundle is activated again.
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
  { timeout: 240_000, tags, retry: 0 },
);

live(
  "a key of another team never takes an app over, and a destroy never deletes an app that is not the recorded one",
  (stack) =>
    Effect.gen(function* () {
      const app = liveApp(stack, "owned");
      yield* app.run(
        Effect.gen(function* () {
          yield* stack.destroy();
          const worker = (extra: Record<string, unknown> = {}) =>
            Sproutboat.Worker("Owned", {
              main,
              name: app.name,
              env: { GREETING: "hello", CONFIG: { ok: true }, ...extra },
            });
          const created = yield* stack.deploy(worker());
          const generation = (yield* Api.getApp({ project: created.workerName })).record_generation;

          // An update that binds a database with migrations fails in the plan, before anything is applied. The
          // database is known to the plan once it is deployed, so it is deployed (a name, no Worker binds it) first.
          const Db = Sproutboat.D1.Database("Db", {
            migrations: path.resolve(import.meta.dirname, "fixtures/local-migrations"),
          });
          yield* stack.deploy(
            Effect.gen(function* () {
              yield* Db;
              return yield* worker();
            }),
          );
          const planned = yield* stack
            .plan(
              Effect.gen(function* () {
                return yield* worker({ DB: Db });
              }),
            )
            .pipe(Effect.exit);
          expect(planned._tag).toEqual("Failure");
          expect(Cause.pretty((planned as Exit.Failure<unknown, unknown>).cause)).toContain(
            "migrations",
          );

          // The record says another team deployed this app: the app of that name here is not this stack's.
          const state = yield* (yield* State).pipe(Effect.provide(stack.state));
          const address = { stack: stack.name, stage: stack.stage, fqn: "Owned" };
          const row = yield* state.get(address);
          if (!row || isActionState(row)) return yield* Effect.die(new Error("no state row"));
          const original = row;
          const tamper = (attr: Record<string, unknown>) =>
            state.set({ ...address, value: { ...row, attr: { ...row.attr, ...attr } } as never });
          yield* Effect.gen(function* () {
            yield* tamper({ teamId: "team_of_somebody_else" });
            // A deploy that changes something reaches the provider (an unchanged one is a noop and touches nothing).
            const switched = yield* stack.deploy(worker({ GREETING: "changed" })).pipe(Effect.exit);
            expect(switched._tag).toEqual("Failure");
            const switchedMessage = Cause.pretty(
              (switched as Exit.Failure<unknown, unknown>).cause,
            );
            expect(switchedMessage).toContain("SproutboatWrongTeam");
            expect(switchedMessage).not.toContain("take the app over with `--adopt`");
            expect((yield* Api.getApp({ project: created.workerName })).record_generation).toEqual(
              generation,
            );

            // The record says the app has another id: the same-team guard refuses the update before building, and a destroy
            // leaves the app that is there.
            yield* tamper({ workerId: "app_that_was_deleted" });
            const overwritten = yield* stack
              .deploy(worker({ GREETING: "changed again" }))
              .pipe(Effect.exit);
            expect(overwritten._tag).toEqual("Failure");
            expect(Cause.pretty((overwritten as Exit.Failure<unknown, unknown>).cause)).toContain(
              "SproutboatNotRecordedApp",
            );
            expect((yield* Api.getApp({ project: created.workerName })).record_generation).toEqual(
              generation,
            );
            yield* stack.destroy().pipe(Effect.exit);
            expect((yield* Api.getApp({ project: created.workerName })).app_id).toEqual(
              created.workerId,
            );
          }).pipe(Effect.ensuring(state.set({ ...address, value: original }).pipe(Effect.orDie)));
        }),
      );
      expect((yield* Api.getApp({ project: app.name }).pipe(Effect.flip))._tag).toEqual("NotFound");
    }),
  { timeout: 240_000, tags, retry: 0 },
);

// No build is used: the refusal comes before one starts.
live(
  "a Worker that binds a D1 database with migrations is refused instead of deployed with an empty database",
  (stack) =>
    Effect.gen(function* () {
      const app = liveApp(stack, "d1-migrations");
      yield* app.run(
        Effect.gen(function* () {
          yield* stack.destroy();
          const exit = yield* stack
            .deploy(
              Sproutboat.Worker("D1Migrations", {
                main,
                name: app.name,
                env: {
                  GREETING: "hello",
                  DB: Sproutboat.D1.Database("Db", {
                    migrations: path.resolve(import.meta.dirname, "fixtures/local-migrations"),
                  }),
                },
              }),
            )
            .pipe(Effect.exit);
          expect(exit._tag).toEqual("Failure");
          const message = Cause.pretty((exit as Exit.Failure<unknown, unknown>).cause);
          expect(message).toContain("SproutboatUnsupportedWorkerConfig");
          expect(message).toContain("migrations");
        }),
      );
      expect((yield* Api.getApp({ project: app.name }).pipe(Effect.flip))._tag).toEqual("NotFound");
    }),
  { timeout: 240_000, tags, retry: 0 },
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
            .deploy(Sproutboat.Worker("BadName", { main, name: "Not_A_Valid_Name" }))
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
  { timeout: 240_000, tags, retry: 0 },
);
