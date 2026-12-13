import * as Sproutboat from "@alchemy.run/sproutboat";
import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Api from "@distilled.cloud/sproutboat";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as path from "pathe";
import { assertTestTeam, fromEnv, liveApp } from "./Env.ts";
import BackendLive from "./fixtures/backend-live.ts";
import { Backend } from "./fixtures/backend.ts";
import Caller from "./fixtures/caller.ts";
import EffectCloud from "./fixtures/effect-cloud.ts";
import { fetchUntil } from "./Http.ts";
import { resourceTypesOf } from "./Types.ts";

const { test } = Test.make({ providers: Sproutboat.providers() });

const tags = ["provider:sproutboat", "provider:sproutboat:worker", "live"];
const live = test.provider.skipIf(!fromEnv);

const json = (url: string) =>
  fetchUntil(url, () => true).pipe(Effect.map((body) => JSON.parse(body)));

// One build: an Effect Worker with KV, R2, D1 and a cron trigger. A store outlives the app that wrote it, so what the cron
// leaves is compared with the time the test started, and never read from an earlier run.
live(
  "KV, R2, D1 and a cron trigger work on the Cloud, and the queue consumer is in the app's record",
  (stack) =>
    Effect.gen(function* () {
      yield* assertTestTeam;
      yield* stack.destroy();
      yield* Effect.gen(function* () {
        const started = Date.now();
        const worker = yield* stack.deploy(
          Effect.gen(function* () {
            return yield* EffectCloud;
          }),
        );
        const url = worker.url!;

        // Nothing was created on Cloudflare.
        expect(
          (yield* resourceTypesOf(stack)).filter((type) => !type.startsWith("Sproutboat.")),
        ).toEqual([]);

        // The Cloud took the bindings and the consumer.
        const deployed = yield* Api.getApp({ project: worker.workerName });
        const kinds = (deployed.spec?.bindings ?? []).map((binding) => binding.kind).sort();
        expect(kinds).toEqual(expect.arrayContaining(["d1", "kv", "queue", "r2"]));
        expect(deployed.spec?.queue_consumers?.length).toBe(1);
        expect(deployed.spec?.crons).toEqual(["* * * * *"]);

        // KV
        yield* json(`${url}/kv-put/color?value=green`);
        expect(yield* json(`${url}/kv-get/color`)).toEqual({ value: "green" });
        // R2
        yield* json(`${url}/r2-put/hello.txt?value=hi`);
        expect(yield* json(`${url}/r2-get/hello.txt`)).toEqual({ value: "hi" });
        // D1: the Worker makes its own tables
        yield* json(`${url}/notes-add?text=${started}`);
        expect(yield* json(`${url}/notes`)).toMatchObject([{ text: String(started) }]);
        // Cron: the trigger leaves the time it ran at in KV, within a couple of minutes
        const cron = yield* json(`${url}/kv-get/cron:last`).pipe(
          Effect.repeat({
            schedule: Schedule.spaced("5 seconds"),
            until: (body) => body.value !== null && Number(body.value) > started,
            times: 36,
          }),
        );
        expect(Number(cron.value)).toBeGreaterThan(started);
      }).pipe(Effect.ensuring(stack.destroy().pipe(Effect.orDie)));
    }),
  { timeout: 360_000, tags, retry: 0 },
);

// One build: the same Worker's queue consumer. FAILS on the Cloud as of 2026-12-13 (see LEFT-BEFORE-UPSTREAM.md): the host
// delivers each batch and the app logs `Uncaught (in queue) TypeError`, while a Worker written without Effect receives the same
// batch. The failure message carries what the Cloud knows (exceptions, the last log lines, the app's queue record).
live(
  "an Effect consumer receives the batches of a queue it produces to on the Cloud",
  (stack) =>
    Effect.gen(function* () {
      yield* assertTestTeam;
      yield* stack.destroy();
      yield* Effect.gen(function* () {
        const worker = yield* stack.deploy(
          Effect.gen(function* () {
            return yield* EffectCloud;
          }),
        );
        const url = worker.url!;
        // Produced over the binding, delivered to the program's consumer, which records it in D1
        const id = `job-${Date.now()}`;
        yield* json(`${url}/enqueue/${id}?text=hello`);
        const processed = yield* json(`${url}/processed`).pipe(
          Effect.repeat({
            schedule: Schedule.spaced("2 seconds"),
            until: (rows) => Array.isArray(rows) && rows.some((row) => row.id === id),
            times: 30,
          }),
        );
        if (!Array.isArray(processed) || !processed.some((row) => row.id === id)) {
          // What the Cloud knows about the queue, for when a batch does not arrive.
          const events = yield* Api.getAppEvents({
            project: worker.workerName,
            kind: "exception",
          }).pipe(Effect.orElseSucceed(() => undefined));
          const logs = yield* Api.getAppLogs({ project: worker.workerName, lines: 40 }).pipe(
            Effect.orElseSucceed(() => undefined),
          );
          const spec = yield* Api.getApp({ project: worker.workerName }).pipe(
            Effect.map((app) => ({
              queues: (app.spec?.bindings ?? []).filter((b) => b.kind === "queue"),
              consumers: app.spec?.queue_consumers,
            })),
          );
          expect({ events, logs: logs?.lines, spec }).toEqual("a delivery");
        }
        expect(processed).toEqual(
          expect.arrayContaining([expect.objectContaining({ id, text: "hello" })]),
        );
      }).pipe(Effect.ensuring(stack.destroy().pipe(Effect.orDie)));
    }),
  { timeout: 240_000, tags, retry: 0 },
);

// One build: the queue and cron paths of a Worker written without Effect, which the CLI's own deploys use.
live(
  "a Worker written without Effect receives queue batches and cron occurrences on the Cloud",
  (stack) =>
    Effect.gen(function* () {
      const app = liveApp(stack, "plain-queue");
      yield* app.run(
        Effect.gen(function* () {
          const worker = yield* stack.deploy(
            Sproutboat.Worker("PlainQueue", {
              main: path.resolve(import.meta.dirname, "fixtures/plain-queue.ts"),
              name: app.name,
              crons: ["* * * * *"],
              env: {
                Cache: Sproutboat.KV.Namespace("PlainQueueCache"),
                Jobs: Sproutboat.Queues.Queue("PlainQueueJobs"),
              },
              consumes: { Jobs: { batchSize: 5, maxWaitTime: "1 second" } },
            }),
          );
          const url = worker.url!;
          const started = Date.now();
          const nonce = `job-${started}`;
          yield* json(`${url}/send/${nonce}`);
          const batch = yield* json(`${url}/kv/queue:${nonce}`).pipe(
            Effect.repeat({
              schedule: Schedule.spaced("2 seconds"),
              until: (body) => body.value !== null,
              times: 30,
            }),
          );
          // A cron occurrence after the deploy: a store outlives the app, so an older time would be an earlier run's.
          const cron = yield* json(`${url}/kv/cron`).pipe(
            Effect.repeat({
              schedule: Schedule.spaced("5 seconds"),
              until: (body) => body.value !== null && Number(body.value) > started,
              times: 36,
            }),
          );
          console.log("QUEUE-BATCH-SHAPE", batch.value);
          expect({ batch: batch.value !== null, cron: Number(cron.value) > started }).toEqual({
            batch: true,
            cron: true,
          });
        }),
      );
    }),
  { timeout: 360_000, tags, retry: 0 },
);

// One build: a Worker written without Effect that hosts a Durable Object, with the provider's default build settings.
live(
  "a Worker written without Effect with a Durable Object and KV runs with the default build",
  (stack) =>
    Effect.gen(function* () {
      const app = liveApp(stack, "plain-do");
      yield* app.run(
        Effect.gen(function* () {
          const worker = yield* stack.deploy(
            Sproutboat.Worker("PlainDo", {
              main: path.resolve(import.meta.dirname, "fixtures/plain-do.ts"),
              name: app.name,
              env: {
                Cache: Sproutboat.KV.Namespace("PlainCache"),
                Counter: Sproutboat.DurableObject("Counter", { className: "Counter" }),
              },
            }),
          );
          const url = worker.url!;
          const first = yield* json(`${url}/counter`);
          const second = yield* json(`${url}/counter`);
          expect(second.count).toBe(first.count + 1);
        }),
      );
    }),
  { timeout: 240_000, tags, retry: 0 },
);

// Two builds: one Worker calls another by method and by request over a service binding.
live(
  "bindWorker and Fetch call another Worker of the team over a service binding",
  (stack) =>
    Effect.gen(function* () {
      yield* assertTestTeam;
      yield* stack.destroy();
      yield* Effect.gen(function* () {
        const deployed = yield* stack.deploy(
          Effect.gen(function* () {
            const backend = yield* Backend;
            const caller = yield* Caller;
            return { backend, caller };
          }).pipe(Effect.provide(BackendLive)),
        );
        const url = deployed.caller.url!;
        expect(yield* json(`${url}/greet/sam`)).toEqual({ value: "hello sam" });
        expect(yield* json(`${url}/fetch`)).toEqual({ value: "backend" });
      }).pipe(Effect.ensuring(stack.destroy().pipe(Effect.orDie)));
    }),
  { timeout: 360_000, tags, retry: 0 },
);
