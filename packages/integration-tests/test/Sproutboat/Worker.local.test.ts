import * as Sproutboat from "@alchemy.run/sproutboat";
import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Cause from "effect/Cause";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as path from "pathe";
import EffectStorage from "./fixtures/effect-storage.ts";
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
        Sproutboat.Worker("EchoLocal", { main, env: { GREETING: "local", CONFIG: { ok: true } } }),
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
          const worker = yield* Sproutboat.Worker("LocalStorage", {
            main: path.resolve(import.meta.dirname, "fixtures/local-storage.ts"),
            // The engine reads `import ... from "cloudflare:workers"` only on a line of its own, which a minified bundle does not leave.
            build: { output: { minify: false } },
            env: {
              GREETING: "hello",
              SECRET: yield* Config.Redacted("DEMO_SECRET").pipe(
                Config.withDefault(Redacted.make("from-the-stack")),
              ),
              Cache: Sproutboat.KV.Namespace("LocalCache"),
              DB: Sproutboat.D1.Database("LocalDb", {
                migrations: path.resolve(import.meta.dirname, "fixtures/local-migrations"),
              }),
              Jobs: Sproutboat.Queues.Queue("LocalJobs"),
              Counter: Sproutboat.DurableObject("Counter", { className: "Counter" }),
            },
            consumes: { Jobs: { batchSize: 5, maxWaitTime: "1 second" } },
          });
          return { worker };
        }),
      );

      // The Worker is the local provider's: a localhost URL and a `dev:` id, so no cloud call ran.
      expect(deployed.worker.workerId).toMatch(/^dev:/);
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
  "an Effect Worker reaches KV, R2, D1 and a queue through the Sproutboat capabilities, on the engine",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();

      const worker = yield* stack.deploy(
        Effect.gen(function* () {
          return yield* EffectStorage;
        }),
      );
      expect(worker.url).toMatch(/^http:\/\/localhost:\d+$/);
      const url = worker.url!;
      const json = (path: string) =>
        fetchUntil(`${url}${path}`, () => true).pipe(Effect.map((body) => JSON.parse(body)));

      // KV
      yield* json("/kv-put/color?value=green");
      expect(yield* json("/kv-get/color")).toEqual({ value: "green" });

      // R2
      yield* json("/r2-put/hello.txt?value=hi");
      expect(yield* json("/r2-get/hello.txt")).toEqual({ value: "hi" });
      expect(yield* json("/r2-get/missing.txt")).toEqual({ value: null });

      // D1: the tables exist because the provider applied ./fixtures/local-migrations to the database's file
      expect(yield* json("/notes")).toEqual([]);
      yield* json("/notes-add?text=first");
      expect(yield* json("/notes")).toMatchObject([{ text: "first" }]);

      // Queue: sent over the binding, delivered to the program's consumer, which records it in D1
      yield* json("/enqueue/job-1?text=hello");
      const processed = yield* json("/processed").pipe(
        Effect.repeat({
          schedule: Schedule.spaced("500 millis"),
          until: (rows) => Array.isArray(rows) && rows.length > 0,
          times: 40,
        }),
      );
      expect(processed).toMatchObject([{ id: "job-1", text: "hello" }]);

      yield* stack.destroy();
    }),
  { timeout: 240_000, tags: [...tags, "provider:sproutboat:d1", "provider:sproutboat:queue"] },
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
  "a Cloudflare setting cast into a Worker is refused when the Worker is declared, and nothing of the stack is applied",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();

      const exit = yield* stack
        .deploy(
          Effect.gen(function* () {
            yield* Sproutboat.KV.Namespace("NeverCreated");
            return yield* Sproutboat.Worker("Cast", {
              main,
              ...({ observability: { enabled: true }, futureCloudflareProp: 1 } as object),
            });
          }),
        )
        .pipe(Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
      const message = Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "";
      expect(message).toContain("SproutboatUnsupportedWorkerConfig");
      expect(message).toContain("observability");
      expect(message).toContain("futureCloudflareProp");

      yield* stack.destroy();
    }),
  { timeout: 120_000, tags },
);

local(
  "a service binding is refused on the engine with a message, instead of reaching another Worker",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();

      const exit = yield* stack
        .deploy(
          Sproutboat.Worker("Caller", {
            main,
            env: { OTHER: Sproutboat.Worker("Callee", { main }) },
          }),
        )
        .pipe(Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
      const message = Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "";
      expect(message).toContain("service bindings are not wired in Sproutboat local dev");

      yield* stack.destroy();
    }),
  { timeout: 120_000, tags },
);

local(
  "a Worker that lists a named entrypoint is refused with a message, not deployed without it",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();

      const exit = yield* stack
        .deploy(
          Effect.gen(function* () {
            return yield* EntrypointHost;
          }).pipe(Effect.provide(EntrypointHostLive)),
        )
        .pipe(Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
      const message = Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "";
      expect(message).toContain("SproutboatUnsupportedWorkerConfig");
      expect(message).toContain("Named entrypoints are not supported");

      yield* stack.destroy();
    }),
  { timeout: 120_000, tags },
);
