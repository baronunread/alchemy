import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Sproutboat from "@alchemy.run/sproutboat";
import * as Alchemy from "alchemy";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import type { Counter as CounterClass } from "./src/worker.ts";

const Cache = Cloudflare.KV.Namespace("Cache");

// SQL migrations in ./migrations are applied to the engine's own SQLite file (no workerd) on every dev start.
const DB = Cloudflare.D1.Database("DB", { migrations: "./migrations" });

const Jobs = Cloudflare.Queues.Queue("Jobs");

const Counter = Cloudflare.DurableObject<CounterClass>("Counter", { className: "Counter" });

export type WorkerEnv = Cloudflare.InferEnv<typeof Worker>;

export const Worker = Cloudflare.Worker("Api", {
  main: "./src/worker.ts",
  // The engine reads `import ... from "cloudflare:workers"` only on a line of its own, which a minified bundle does not leave.
  build: { output: { minify: false } },
  env: {
    // A plain value is a var; a `Redacted` value is a secret. `.dev.vars` overrides it in dev (the file wins, as in Wrangler).
    GREETING: "hello from Alchemy on Sproutboat",
    SECRET: Config.Redacted("DEMO_SECRET").pipe(
      Config.withDefault(Redacted.make("from-the-stack")),
    ),
    Cache,
    DB,
    Jobs,
    Counter,
  },
  // `PORT=8788 bun alchemy dev` moves it. Without a port the engine picks a free one.
  dev: process.env.PORT ? { port: Number(process.env.PORT) } : { port: 8787 },
});

export default Alchemy.Stack(
  "SproutboatDev",
  {
    providers: Sproutboat.providers(),
    state: Alchemy.localState(),
  },
  Effect.gen(function* () {
    const queue = yield* Jobs;
    const worker = yield* Worker;
    // The same Worker consumes the queue it produces to: its `queue(batch)` handler runs on the engine.
    yield* Cloudflare.Queues.Consumer("JobsConsumer", {
      queueId: queue.queueId,
      scriptName: worker.workerName,
      settings: { batchSize: 5, maxWaitTimeMs: 1000, maxRetries: 2 },
    });
    return { url: worker.url.as<string>() };
  }),
);
