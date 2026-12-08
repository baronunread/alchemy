import {
  ASSETS_DIR,
  checkPool,
  toWrangler,
  type WranglerOutput,
} from "@alchemy.run/sproutd/internal/Wrangler";
import { describe, expect, it } from "@alchemy.run/test";
import {
  DEFAULT_COMPATIBILITY_DATE,
  type WorkerBinding,
  type WorkerDescription,
} from "@alchemy.run/workerd";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";

/** A Worker as a pool hands it over, with one field changed per case. */
const worker = (overrides: Partial<WorkerDescription> = {}): WorkerDescription => ({
  id: "Api",
  name: "api",
  port: 20080,
  route: {},
  main: "./src/api.ts",
  external: false,
  deployment: false,
  compatibility: { date: DEFAULT_COMPATIBILITY_DATE, flags: ["nodejs_compat"] },
  bindings: [],
  secrets: {},
  durableObjects: [],
  sqlMigrations: {},
  crons: [],
  tails: [],
  streamingTails: [],
  outbound: undefined,
  queueConsumers: [],
  workflows: [],
  assets: undefined,
  build: undefined,
  ...overrides,
});

const options = { port: 20080, mainPath: "/app/main.mjs" };

const configOf = (
  description: WorkerDescription,
  opts: { port: number; mainPath: string } = options,
): Promise<WranglerOutput> => Effect.runPromise(toWrangler(description, opts));

const refusalOf = (description: WorkerDescription) =>
  Effect.runPromise(Effect.flip(toWrangler(description, options)));

const poolRefusalOf = (workers: ReadonlyArray<WorkerDescription>) =>
  Effect.runPromise(Effect.flip(checkPool(workers)));

const plainText = (name: string, text: string): WorkerBinding => ({
  type: "plain_text",
  name,
  text,
});

const kv = (name: string, namespace: string): WorkerBinding => ({
  type: "kv_namespace",
  name,
  namespace,
});

describe("Sproutd/Wrangler", { tags: ["unit", "local"] }, () => {
  it("writes the name, the bundled entry, compatibility and the port", async () => {
    const { config, secretNames, experimental, warnings } = await configOf(worker());
    expect(config).toStrictEqual({
      name: "api",
      main: "/app/main.mjs",
      compatibility_date: DEFAULT_COMPATIBILITY_DATE,
      compatibility_flags: ["nodejs_compat"],
      dev: { port: 20080 },
    });
    expect(secretNames).toStrictEqual([]);
    expect(experimental).toBe(false);
    expect(warnings).toStrictEqual([]);
  });

  it("maps plain_text and json bindings to vars, and declares the secret names", async () => {
    const { config, secretNames } = await configOf(
      worker({
        bindings: [
          plainText("GREETING", "hello"),
          { type: "json", name: "LIMITS", json: { cpuMs: 50, region: "nbg1" } },
          { type: "json", name: "COUNT", json: 3 },
          { type: "secret_text", name: "TOKEN" },
          { type: "secret_text", name: "API_KEY" },
        ],
        secrets: {
          TOKEN: Redacted.make("never-in-the-file"),
          API_KEY: Redacted.make("also-never-in-the-file"),
        },
      }),
    );
    expect(config.vars).toStrictEqual({
      COUNT: 3,
      GREETING: "hello",
      LIMITS: { cpuMs: 50, region: "nbg1" },
    });
    // The names, sorted, are what the build turns into `env.TOKEN` and
    // `env.API_KEY`; the values stay in `secrets.env` on the box.
    expect(config.secrets).toStrictEqual({ required: ["API_KEY", "TOKEN"] });
    expect(secretNames).toStrictEqual(["API_KEY", "TOKEN"]);
    expect(JSON.stringify(config)).not.toContain("never-in-the-file");
    expect(JSON.stringify(config)).not.toContain("also-never-in-the-file");
  });

  it("maps a Durable Object namespace of this Worker, SQLite as a migration", async () => {
    const { config } = await configOf(
      worker({
        bindings: [{ type: "durable_object_namespace", name: "ROOMS", className: "Room" }],
        durableObjects: [{ className: "Room", sqlite: true }],
      }),
    );
    expect(config.durable_objects).toStrictEqual({
      bindings: [{ name: "ROOMS", class_name: "Room" }],
    });
    expect(config.migrations).toStrictEqual([{ tag: "v1", new_sqlite_classes: ["Room"] }]);
  });

  it("puts a class whose storage is not SQLite in new_classes", async () => {
    const { config } = await configOf(
      worker({
        bindings: [
          {
            type: "durable_object_namespace",
            name: "COUNTERS",
            className: "Counter",
            storage: "legacy-kv",
          },
        ],
        durableObjects: [{ className: "Counter", sqlite: false }],
      }),
    );
    expect(config.migrations).toStrictEqual([{ tag: "v1", new_classes: ["Counter"] }]);
  });

  it("maps KV, D1 and R2 bindings", async () => {
    const { config } = await configOf(
      worker({
        bindings: [
          kv("SESSIONS", "sessions"),
          { type: "d1", name: "DB", database: "app-db" },
          { type: "r2_bucket", name: "FILES", bucket: "uploads" },
        ],
      }),
    );
    expect(config.kv_namespaces).toStrictEqual([{ binding: "SESSIONS", id: "sessions" }]);
    expect(config.d1_databases).toStrictEqual([
      { binding: "DB", database_name: "app-db", database_id: "app-db" },
    ]);
    expect(config.r2_buckets).toStrictEqual([{ binding: "FILES", bucket_name: "uploads" }]);
  });

  it("maps queue producers and consumers", async () => {
    const { config } = await configOf(
      worker({
        bindings: [{ type: "queue", name: "JOBS", queue: "jobs" }],
        queueConsumers: [
          {
            queue: "jobs",
            maxBatchSize: 10,
            maxBatchTimeout: 1,
            maxRetries: 3,
            retryDelay: 5,
            deadLetterQueue: "jobs-dlq",
            maxConcurrency: 2,
          },
        ],
      }),
    );
    expect(config.queues).toStrictEqual({
      producers: [{ binding: "JOBS", queue: "jobs" }],
      consumers: [
        {
          queue: "jobs",
          max_batch_size: 10,
          max_batch_timeout: 1,
          max_retries: 3,
          retry_delay: 5,
          dead_letter_queue: "jobs-dlq",
          max_concurrency: 2,
        },
      ],
    });
  });

  it("maps a service binding and asks for --experimental", async () => {
    const { config, experimental } = await configOf(
      worker({ bindings: [{ type: "service", name: "PEER", service: "peer" }] }),
    );
    expect(config.services).toStrictEqual([{ binding: "PEER", service: "peer" }]);
    expect(experimental).toBe(true);
  });

  it("refuses a service binding with a named entrypoint", async () => {
    const error = await refusalOf(
      worker({
        bindings: [{ type: "service", name: "PEER", service: "peer", entrypoint: "Api" }],
      }),
    );
    expect(error._tag).toBe("Sproutd.BindingRefused");
    expect((error as { binding: string }).binding).toBe("PEER");
    expect(error.message).toContain("'Api'");
    expect(error.message).toContain("named entrypoints");
  });

  it("refuses a service binding with props", async () => {
    const error = await refusalOf(
      worker({
        bindings: [
          {
            type: "service",
            name: "PEER",
            service: "peer",
            // Alchemy carries a per-binding value as a JSON binding.
            props: { type: "json", name: "PEER_PROPS", json: { tenant: "acme" } },
          },
        ],
      }),
    );
    expect(error._tag).toBe("Sproutd.BindingRefused");
    expect((error as { binding: string }).binding).toBe("PEER");
    expect(error.message).toContain("props");
  });

  it("maps an Analytics Engine binding, asks for --experimental, and warns about the sink", async () => {
    const { config, experimental, warnings } = await configOf(
      worker({
        bindings: [{ type: "analytics_engine", name: "EVENTS", service: "collector" }],
      }),
    );
    expect(config.analytics_engine_datasets).toStrictEqual([
      { binding: "EVENTS", dataset: "EVENTS" },
    ]);
    expect(experimental).toBe(true);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("'EVENTS'");
    expect(warnings[0]).toContain("'collector'");
    expect(warnings[0]).toContain("forwards none");
  });

  it("warns that an external Worker's D1 migrations are never applied", async () => {
    const d1: WorkerBinding = {
      type: "d1",
      name: "DB",
      database: "app-db",
      migrations: { dir: "./migrations" },
    };
    const external = await configOf(worker({ external: true, bindings: [d1] }));
    expect(external.warnings).toHaveLength(1);
    expect(external.warnings[0]).toContain("'DB'");
    expect(external.warnings[0]).toContain("never applied");
    const generated = await configOf(worker({ bindings: [d1] }));
    expect(generated.warnings).toStrictEqual([]);
  });

  it("maps a rate limit binding", async () => {
    const { config } = await configOf(
      worker({
        bindings: [
          {
            type: "ratelimit",
            name: "LIMITER",
            namespace: "login",
            limit: 10,
            period: 60,
          },
        ],
      }),
    );
    expect(config.ratelimits).toStrictEqual([
      { name: "LIMITER", namespace_id: "login", simple: { limit: 10, period: 60 } },
    ]);
  });

  it("maps static assets beside the wrangler file and asks for --experimental", async () => {
    const { config, experimental } = await configOf(
      worker({
        bindings: [{ type: "assets", name: "ASSETS" }],
        assets: {
          directory: "./public",
          htmlHandling: "force-trailing-slash",
          notFoundHandling: "single-page-application",
          runWorkerFirst: true,
        },
      }),
    );
    expect(config.assets).toStrictEqual({
      directory: ASSETS_DIR,
      binding: "ASSETS",
      html_handling: "force-trailing-slash",
      not_found_handling: "single-page-application",
      run_worker_first: true,
    });
    expect(experimental).toBe(true);
  });

  it("maps crons to triggers", async () => {
    const { config } = await configOf(worker({ crons: ["0 * * * *", "*/5 * * * *"] }));
    expect(config.triggers).toStrictEqual({ crons: ["0 * * * *", "*/5 * * * *"] });
  });

  const refusedBindings: ReadonlyArray<readonly [string, WorkerBinding]> = [
    [
      "a Workflow",
      {
        type: "workflow",
        name: "ORDERS",
        workflowName: "orders",
        className: "Orders",
      },
    ],
    [
      "Hyperdrive",
      {
        type: "hyperdrive",
        name: "DATABASE",
        host: "db.example",
        port: 5432,
        database: "app",
        user: "app",
        scheme: "postgres",
        passwordBinding: "DATABASE_PASSWORD",
      },
    ],
    [
      "Memory Cache",
      {
        type: "memory_cache",
        name: "CACHE",
        id: "cache",
        maxKeys: 100,
        maxValueSize: 1024,
        maxTotalValueSize: 4096,
      },
    ],
    ["a Dynamic Worker loader", { type: "worker_loader", name: "LOADER" }],
  ];

  for (const [label, binding] of refusedBindings) {
    it(`refuses ${label}`, async () => {
      const error = await refusalOf(worker({ bindings: [binding] }));
      expect(error._tag).toBe("Sproutd.BindingRefused");
      expect((error as { worker: string }).worker).toBe("Api");
      expect((error as { binding: string }).binding).toBe(binding.name);
      expect(error.message).toContain(`'${binding.name}'`);
      expect(error.message).toContain("sproutd");
    });
  }

  it("refuses a Durable Object class that lives in another Worker", async () => {
    const error = await refusalOf(
      worker({
        bindings: [
          {
            type: "durable_object_namespace",
            name: "ROOMS",
            className: "Room",
            scriptName: "rooms",
          },
        ],
      }),
    );
    expect(error._tag).toBe("Sproutd.CrossWorkerObjectRefused");
    expect((error as { scriptName: string }).scriptName).toBe("rooms");
    expect(error.message).toContain("'ROOMS'");
    expect(error.message).toContain("'rooms'");
    expect(error.message).toContain("Workerd pool");
  });

  it("refuses an assets binding with no assets directory", async () => {
    const error = await refusalOf(worker({ bindings: [{ type: "assets", name: "ASSETS" }] }));
    expect(error._tag).toBe("Sproutd.BindingRefused");
    expect((error as { binding: string }).binding).toBe("ASSETS");
    expect(error.message).toContain("`assets`");
  });

  const refusedFeatures: ReadonlyArray<readonly [string, string, Partial<WorkerDescription>]> = [
    ["a named deployment", "deployment", { deployment: true }],
    ["a tail consumer", "tail_consumers", { tails: ["tailer"] }],
    ["a streaming tail consumer", "streaming_tail_consumers", { streamingTails: ["tailer"] }],
    ["an outbound Worker", "outbound", { outbound: "proxy" }],
    [
      "a Workflow",
      "workflows",
      {
        workflows: [{ name: "orders", className: "Orders" }],
      },
    ],
  ];

  for (const [label, feature, overrides] of refusedFeatures) {
    it(`refuses ${label}`, async () => {
      const error = await refusalOf(worker(overrides));
      expect(error._tag).toBe("Sproutd.WorkerFeatureRefused");
      expect((error as { worker: string }).worker).toBe("Api");
      expect((error as { feature: string }).feature).toBe(feature);
      expect(error.message).toContain("'Api'");
    });
  }

  it("lets one Worker bind two names for the same data", async () => {
    await Effect.runPromise(
      checkPool([
        worker({
          bindings: [
            { type: "kv_namespace", name: "A", namespace: "sessions" },
            { type: "kv_namespace", name: "B", namespace: "sessions" },
          ],
        }),
      ]),
    );
  });

  it("lets two Workers bind different data names", async () => {
    await Effect.runPromise(
      checkPool([
        worker({ bindings: [kv("SESSIONS", "sessions")] }),
        worker({ id: "Admin", bindings: [kv("SESSIONS", "admin-sessions")] }),
      ]),
    );
  });

  const sharedData: ReadonlyArray<readonly [string, string, WorkerBinding, WorkerBinding]> = [
    ["a KV namespace", "kv_namespace", kv("SESSIONS", "sessions"), kv("SESSIONS", "sessions")],
    [
      "a D1 database",
      "d1",
      { type: "d1", name: "DB", database: "app-db" },
      { type: "d1", name: "DB", database: "app-db" },
    ],
    [
      "an R2 bucket",
      "r2_bucket",
      { type: "r2_bucket", name: "FILES", bucket: "uploads" },
      { type: "r2_bucket", name: "FILES", bucket: "uploads" },
    ],
  ];

  for (const [label, type, first, second] of sharedData) {
    it(`refuses ${label} bound by two Workers of one pool`, async () => {
      const error = await poolRefusalOf([
        worker({ bindings: [first] }),
        worker({ id: "Admin", bindings: [second] }),
      ]);
      expect(error._tag).toBe("Sproutd.SharedDataRefused");
      expect((error as { type: string }).type).toBe(type);
      expect((error as { workers: ReadonlyArray<string> }).workers).toStrictEqual(["Admin", "Api"]);
      expect(error.message).toContain("'Admin'");
      expect(error.message).toContain("'Api'");
      expect(error.message).toContain("service binding");
    });
  }

  it("lets one Worker produce and consume its queue", async () => {
    await Effect.runPromise(
      checkPool([
        worker({
          bindings: [{ type: "queue", name: "JOBS", queue: "jobs" }],
          queueConsumers: [{ queue: "jobs" }],
        }),
      ]),
    );
  });

  it("lets one Worker consume a queue it does not send to", async () => {
    // The build gives such a Worker a binding named after the queue, so it is
    // one app's own queue, as sproutd serves it.
    await Effect.runPromise(checkPool([worker({ queueConsumers: [{ queue: "jobs" }] })]));
  });

  it("refuses a queue whose consumer is another Worker", async () => {
    const error = await poolRefusalOf([
      worker({ bindings: [{ type: "queue", name: "JOBS", queue: "jobs" }] }),
      worker({ id: "Admin", queueConsumers: [{ queue: "jobs" }] }),
    ]);
    expect(error._tag).toBe("Sproutd.CrossWorkerQueueRefused");
    expect((error as { queue: string }).queue).toBe("jobs");
    expect((error as { producers: ReadonlyArray<string> }).producers).toStrictEqual(["Api"]);
    expect((error as { consumers: ReadonlyArray<string> }).consumers).toStrictEqual(["Admin"]);
    expect(error.message).toContain("'jobs'");
    expect(error.message).toContain("'Api'");
    expect(error.message).toContain("'Admin'");
    expect(error.message).toContain("private to its app");
  });

  it("refuses a queue two Workers send to", async () => {
    const error = await poolRefusalOf([
      worker({ bindings: [{ type: "queue", name: "JOBS", queue: "jobs" }] }),
      worker({ id: "Admin", bindings: [{ type: "queue", name: "JOBS", queue: "jobs" }] }),
    ]);
    expect(error._tag).toBe("Sproutd.CrossWorkerQueueRefused");
    expect((error as { producers: ReadonlyArray<string> }).producers).toStrictEqual([
      "Admin",
      "Api",
    ]);
  });

  // The rooms example, as its pool hands it over: api.ts imports the Room
  // class (room.ts) and is provided the pool from cluster.ts. A pool adds
  // the four ALCHEMY_* vars to every Worker (`Worker.ts`, `descriptionOf`).
  it("snapshots the workerd-rooms example's wrangler file", async () => {
    const api: WorkerDescription = worker({
      bindings: [
        plainText("ALCHEMY_PHASE", "runtime"),
        { type: "plain_text", name: "ALCHEMY_WORKER_NAME", text: "api" },
        { type: "plain_text", name: "ALCHEMY_STACK_NAME", text: "WorkerdRooms" },
        { type: "plain_text", name: "ALCHEMY_STAGE", text: "test" },
        { type: "durable_object_namespace", name: "Room", className: "Room" },
      ],
      durableObjects: [{ className: "Room", sqlite: true }],
    });
    const { config, secretNames, experimental } = await configOf(api);
    expect(config).toStrictEqual({
      name: "api",
      main: "/app/main.mjs",
      compatibility_date: DEFAULT_COMPATIBILITY_DATE,
      compatibility_flags: ["nodejs_compat"],
      dev: { port: 20080 },
      vars: {
        ALCHEMY_PHASE: "runtime",
        ALCHEMY_WORKER_NAME: "api",
        ALCHEMY_STACK_NAME: "WorkerdRooms",
        ALCHEMY_STAGE: "test",
      },
      durable_objects: {
        bindings: [{ name: "Room", class_name: "Room" }],
      },
      migrations: [{ tag: "v1", new_sqlite_classes: ["Room"] }],
    });
    expect(secretNames).toStrictEqual([]);
    expect(experimental).toBe(false);
  });
});
