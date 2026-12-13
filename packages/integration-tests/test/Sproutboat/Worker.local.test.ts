import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Sproutboat from "@alchemy.run/sproutboat";
import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as path from "pathe";
import EntrypointHostLive, { EntrypointHost } from "./fixtures/entrypoint-host.ts";
import ObjectsApiLive, { ObjectsApi } from "./fixtures/objects-layout.ts";
import { fetchUntil } from "./Http.ts";

// `dev: true` is what `alchemy dev` runs: the Worker must run on Sproutboat's engine
// (`@sproutboat/dev`, in the dev sidecar), never on Cloudflare's workerd and never on Sproutboat Cloud.
const { test } = Test.make({ providers: Sproutboat.providers(), dev: true });

// `@sproutboat/dev` is published (engine API 1). Run when it resolves, or when `SPROUTBOAT_DEV_ENGINE` points at a
// checkout's `src/index.ts`: the provider loads that specifier instead of the package. Without either, the engine
// cannot load, which `Worker.local.unavailable.test.ts` covers on its own.
const engineSpecifier = process.env.SPROUTBOAT_DEV_ENGINE ?? "@sproutboat/dev";
const engineResolves = (() => {
  try {
    import.meta.resolve(engineSpecifier);
    return true;
  } catch {
    return false;
  }
})();
const local = test.provider.skipIf(!engineResolves);

const tags = ["local", "provider:sproutboat", "provider:sproutboat:worker"];

const main = path.resolve(import.meta.dirname, "fixtures/echo.ts");

local(
  "a Worker runs locally in dev mode and is not deployed to Sproutboat Cloud",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();

      const worker = yield* stack.deploy(
        Cloudflare.Worker("EchoLocal", { main, env: { GREETING: "local", CONFIG: { ok: true } } }),
      );
      // The local provider's URL is a localhost one; Sproutboat's is `https://...sproutboat.app`.
      expect(worker.url).toMatch(/^http:\/\/localhost:\d+/);
      expect(worker.workerId).toMatch(/^dev:/);

      const body = yield* fetchUntil(worker.url!, (text) => text.includes('"local"'));
      expect(JSON.parse(body)).toMatchObject({ greeting: "local", config: { ok: true } });

      yield* stack.destroy();
    }),
  { timeout: 120_000, tags },
);

const request = (method: string, url: string) =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient;
    const response = yield* client.execute(HttpClientRequest.make(method as "GET")(url));
    return { status: response.status, body: yield* response.text };
  }).pipe(Effect.orDie);

local(
  "a Worker with KV, D1, a queue and a Durable Object runs on the engine, with no workerd",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();

      const deployed = yield* stack.deploy(
        Effect.gen(function* () {
          const queue = yield* Cloudflare.Queues.Queue("LocalJobs");
          const worker = yield* Cloudflare.Worker("LocalStorage", {
            main: path.resolve(import.meta.dirname, "fixtures/local-storage.ts"),
            // The engine reads `import ... from "cloudflare:workers"` only on a line of its own, which a minified bundle does not leave.
            build: { output: { minify: false } },
            env: {
              GREETING: "hello",
              SECRET: yield* Config.Redacted("DEMO_SECRET").pipe(
                Config.withDefault(Redacted.make("from-the-stack")),
              ),
              Cache: Cloudflare.KV.Namespace("LocalCache"),
              DB: Cloudflare.D1.Database("LocalDb", {
                migrations: path.resolve(import.meta.dirname, "fixtures/local-migrations"),
              }),
              Jobs: queue,
              Counter: Cloudflare.DurableObject("Counter", { className: "Counter" }),
            },
          });
          yield* Cloudflare.Queues.Consumer("LocalJobsConsumer", {
            queueId: queue.queueId,
            scriptName: worker.workerName,
            settings: { batchSize: 5, maxWaitTimeMs: 1000 },
          });
          return { queue, worker };
        }),
      );

      // The ids are the local providers' `dev:` ones: no cloud call ran.
      expect(deployed.queue.queueId).toMatch(/^dev:/);
      expect(deployed.worker.url).toMatch(/^http:\/\/localhost:\d+$/);
      const url = deployed.worker.url!;

      const root = yield* fetchUntil(`${url}/`, (text) => text.includes('"greeting"'));
      expect(JSON.parse(root)).toMatchObject({
        greeting: "hello",
        secretLength: "from-the-stack".length,
      });

      // KV
      expect((yield* request("PUT", `${url}/kv/color`)).status).toBe(204);
      expect((yield* request("GET", `${url}/kv/color`)).status).toBe(200);

      // D1: the table exists because the provider applied ./fixtures/local-migrations to the engine's file
      expect(JSON.parse((yield* request("GET", `${url}/notes`)).body)).toEqual([]);
      expect((yield* request("POST", `${url}/notes?text=first`)).status).toBe(201);
      expect(JSON.parse((yield* request("GET", `${url}/notes`)).body)).toMatchObject([
        { text: "first" },
      ]);

      // Queue: produced over the binding, delivered to the Worker's queue() handler, which records it in D1
      expect((yield* request("POST", `${url}/jobs?text=job-1`)).status).toBe(202);
      const processed = yield* request("GET", `${url}/processed`).pipe(
        Effect.repeat({
          schedule: Schedule.spaced("500 millis"),
          until: (response) => response.body.includes("job-1"),
          times: 40,
        }),
      );
      expect(JSON.parse(processed.body)).toMatchObject([{ text: "job-1" }]);

      // Durable Object
      const first = JSON.parse((yield* request("POST", `${url}/counter`)).body).count as number;
      const second = JSON.parse((yield* request("POST", `${url}/counter`)).body).count as number;
      expect(second).toBe(first + 1);

      yield* stack.destroy();
    }),
  { timeout: 180_000, tags: [...tags, "provider:sproutboat:d1", "provider:sproutboat:queue"] },
);

local(
  "an Effect Worker that lists its Durable Objects under `objects` runs on the engine",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();

      const worker = yield* stack.deploy(
        Effect.gen(function* () {
          return yield* ObjectsApi;
        }).pipe(Effect.provide(ObjectsApiLive)),
      );
      expect(worker.url).toMatch(/^http:\/\/localhost:\d+$/);

      const url = worker.url!;
      const first = yield* fetchUntil(`${url}/hit`, (text) => text.includes('"n"'));
      const second = yield* fetchUntil(`${url}/hit`, (text) => text.includes('"n"'));
      expect(JSON.parse(second).n).toBe(JSON.parse(first).n + 1);

      yield* stack.destroy();
    }),
  { timeout: 180_000, tags },
);

local(
  "a Worker that lists a named entrypoint is refused with a message, not deployed without it",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();

      const error = yield* stack
        .deploy(
          Effect.gen(function* () {
            return yield* EntrypointHost;
          }).pipe(Effect.provide(EntrypointHostLive)),
        )
        .pipe(Effect.flip);
      expect(error._tag).toBe("SproutboatLocalDevBuildError");
      expect((error as { message: string }).message).toContain("named entrypoints (Admin)");

      yield* stack.destroy();
    }),
  { timeout: 120_000, tags },
);
