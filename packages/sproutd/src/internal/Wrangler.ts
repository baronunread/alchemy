/**
 * A Worker's description as the `wrangler.jsonc` that `sproutd serve` and the
 * compile kit read, plus the refusals of plan 2.4 and 2.6: every binding and
 * Worker feature sproutd cannot run is a typed error raised while planning.
 *
 * The mapping follows plan 146 section 2.4 and sproutd's own field table
 * (`src/sproutd-wrangler.h`, `sproutd serve -h`). Two answers it relies on:
 *
 * - `ratelimit` bindings are served: `ratelimits` is a field the build
 *   consumes, and the runtime stores rate-limit windows in the app's
 *   `store.sqlite` (`docs/bindings.md`, "Where the data lives").
 * - A Durable Object namespace that names another Worker's class
 *   (`script_name`) is not served: an object runs in the Worker whose module
 *   declares its class (`docs/bindings.md`, "Durable Objects"), and sproutd
 *   reads only the binding names from `durable_objects`.
 *
 * @internal
 */
import type { WorkerBinding, WorkerDescription } from "@alchemy.run/workerd";
import * as Effect from "effect/Effect";
import {
  BindingRefused,
  CrossWorkerObjectRefused,
  CrossWorkerQueueRefused,
  SharedDataRefused,
  type SproutdRefusal,
  WorkerFeatureRefused,
} from "./Errors.ts";

/**
 * The folder beside the app's `wrangler.jsonc` the pool copies a Worker's
 * `assets` directory into, so the file can name it relative to itself.
 */
export const ASSETS_DIR = "assets";

/**
 * The `wrangler.jsonc` the pool writes for one Worker, as a JSON object.
 * Only the fields whose value is known are present; `dev.port` is the
 * Worker's own listen port.
 */
export interface WranglerConfig {
  readonly name: string;
  readonly main: string;
  readonly compatibility_date: string;
  readonly compatibility_flags: ReadonlyArray<string>;
  readonly dev: { readonly port: number };
  /** Strings from `plain_text` bindings; numbers, booleans and objects from `json` ones. */
  readonly vars?: Readonly<Record<string, unknown>>;
  readonly durable_objects?: Readonly<{
    bindings: ReadonlyArray<Readonly<{ name: string; class_name: string }>>;
  }>;
  /** One entry that creates every class: a compile has no earlier migration history. */
  readonly migrations?: ReadonlyArray<
    Readonly<{
      tag: string;
      new_sqlite_classes?: ReadonlyArray<string>;
      new_classes?: ReadonlyArray<string>;
    }>
  >;
  readonly kv_namespaces?: ReadonlyArray<Readonly<{ binding: string; id: string }>>;
  readonly d1_databases?: ReadonlyArray<
    Readonly<{ binding: string; database_name: string; database_id: string }>
  >;
  readonly r2_buckets?: ReadonlyArray<Readonly<{ binding: string; bucket_name: string }>>;
  readonly queues?: Readonly<{
    producers?: ReadonlyArray<Readonly<{ binding: string; queue: string }>>;
    consumers?: ReadonlyArray<Readonly<Record<string, unknown>>>;
  }>;
  readonly services?: ReadonlyArray<Readonly<{ binding: string; service: string }>>;
  readonly assets?: Readonly<Record<string, unknown>>;
  readonly triggers?: Readonly<{ crons: ReadonlyArray<string> }>;
  /**
   * The names of the Worker's secrets, never their values: the build reads
   * this list and declares exactly these names as the app's environment, so
   * `env.NAME` is defined. The values come from `secrets.env` on the box.
   */
  readonly secrets?: Readonly<{ required: ReadonlyArray<string> }>;
  readonly analytics_engine_datasets?: ReadonlyArray<
    Readonly<{ binding: string; dataset: string }>
  >;
  readonly ratelimits?: ReadonlyArray<
    Readonly<{
      name: string;
      namespace_id: string;
      simple: Readonly<{ limit: number; period: number }>;
    }>
  >;
  readonly [field: string]: unknown;
}

/** What a Worker's description becomes: its wrangler file and what the pool does beside it. */
export interface WranglerOutput {
  readonly config: WranglerConfig;
  /** The names of the Worker's secret bindings, also in `config.secrets.required`: never a value, which is written to `secrets.env`. */
  readonly secretNames: ReadonlyArray<string>;
  /** `sproutd serve` needs `--experimental`: the Worker has a service, an Analytics Engine or an assets binding. */
  readonly experimental: boolean;
  /**
   * What the pool cannot deliver as asked, one sentence each, for it to
   * print: a binding that is served differently from Cloudflare, such as an
   * Analytics Engine sink that receives no data.
   */
  readonly warnings: ReadonlyArray<string>;
}

/** The binding a refusals names, as `BindingRefused` wants it. */
const bindingRefused = (worker: WorkerDescription, binding: WorkerBinding, instead: string) =>
  new BindingRefused({
    worker: worker.id,
    binding: binding.name,
    type: binding.type,
    message: `Worker '${worker.id}' binds '${binding.name}' as a ${binding.type}, which sproutd does not serve. ${instead}`,
  });

/** The feature a refusal names, as `WorkerFeatureRefused` wants it. */
const featureRefused = (worker: WorkerDescription, feature: string, message: string) =>
  new WorkerFeatureRefused({ worker: worker.id, feature, message });

/** The queue fields Wrangler's consumer names, in its spelling. */
const queueConsumerOf = (consumer: WorkerDescription["queueConsumers"][number]) => ({
  queue: consumer.queue,
  ...(consumer.maxBatchSize === undefined ? {} : { max_batch_size: consumer.maxBatchSize }),
  ...(consumer.maxBatchTimeout === undefined
    ? {}
    : { max_batch_timeout: consumer.maxBatchTimeout }),
  ...(consumer.maxRetries === undefined ? {} : { max_retries: consumer.maxRetries }),
  ...(consumer.retryDelay === undefined ? {} : { retry_delay: consumer.retryDelay }),
  ...(consumer.deadLetterQueue === undefined
    ? {}
    : { dead_letter_queue: consumer.deadLetterQueue }),
  ...(consumer.maxConcurrency === undefined ? {} : { max_concurrency: consumer.maxConcurrency }),
});

/**
 * Turn one Worker's description into its wrangler config. `port` is its
 * listen port and `mainPath` the path of its bundled entry, as the kit sees
 * it. Refuses, as typed errors naming the Worker and the binding, everything
 * sproutd cannot run: Workflows, Hyperdrive, Memory Cache, Dynamic Workers
 * (`worker_loader`), another Worker's Durable Object class, tails, an
 * outbound Worker and a named deployment.
 */
export const toWrangler = (
  worker: WorkerDescription,
  options: { readonly port: number; readonly mainPath: string },
): Effect.Effect<WranglerOutput, SproutdRefusal> =>
  Effect.gen(function* () {
    if (worker.deployment) {
      return yield* featureRefused(
        worker,
        "deployment",
        `Worker '${worker.id}' is published as a named deployment. sproutd serves one version of each app and swaps it between requests: remove \`deployment\`, or host the Worker on a Workerd pool.`,
      );
    }
    if (worker.tails.length > 0) {
      return yield* featureRefused(
        worker,
        "tail_consumers",
        `Worker '${worker.id}' sends its events to the tail Worker(s) ${worker.tails.map((tail) => `'${tail}'`).join(", ")}. sproutd has no tail consumers: read the app's log with \`sproutd logs\` on the box instead.`,
      );
    }
    if (worker.streamingTails.length > 0) {
      return yield* featureRefused(
        worker,
        "streaming_tail_consumers",
        `Worker '${worker.id}' streams its events to ${worker.streamingTails.map((tail) => `'${tail}'`).join(", ")}. sproutd has no streaming tail consumers: read the app's log with \`sproutd logs\` on the box instead.`,
      );
    }
    if (worker.outbound !== undefined) {
      return yield* featureRefused(
        worker,
        "outbound",
        `Worker '${worker.id}' sends its outbound requests through '${worker.outbound}'. sproutd has no outbound Worker: the app reaches the internet directly.`,
      );
    }
    if (worker.workflows.length > 0) {
      return yield* featureRefused(
        worker,
        "workflows",
        `Worker '${worker.id}' hosts the Workflow(s) ${worker.workflows.map((workflow) => `'${workflow.name}'`).join(", ")}. sproutd has no Workflow engine: run the work in a Durable Object, or host the Worker on a Workerd pool.`,
      );
    }

    const bindings = [...worker.bindings].sort((a, b) => a.name.localeCompare(b.name));

    const vars: Record<string, unknown> = {};
    const secretNames: string[] = [];
    const durableObjectBindings: Array<{ name: string; class_name: string }> = [];
    const kvNamespaces: Array<{ binding: string; id: string }> = [];
    const d1Databases: Array<{ binding: string; database_name: string; database_id: string }> = [];
    const r2Buckets: Array<{ binding: string; bucket_name: string }> = [];
    const queueProducers: Array<{ binding: string; queue: string }> = [];
    const services: Array<{ binding: string; service: string }> = [];
    const analyticsEngineDatasets: Array<{ binding: string; dataset: string }> = [];
    const ratelimits: Array<{
      name: string;
      namespace_id: string;
      simple: { limit: number; period: number };
    }> = [];
    /** Each class the module exports, and whether its storage is SQLite. */
    const classes = new Map<string, boolean>();
    for (const durableObject of worker.durableObjects) {
      classes.set(durableObject.className, durableObject.sqlite);
    }
    let assetsBinding: string | undefined;
    let experimental = false;
    const warnings: string[] = [];

    for (const binding of bindings) {
      switch (binding.type) {
        case "plain_text":
          vars[binding.name] = binding.text;
          break;
        case "json":
          if (binding.json !== undefined) vars[binding.name] = binding.json;
          break;
        case "secret_text":
          // Its value is in `secrets.env`, never in the wrangler file.
          secretNames.push(binding.name);
          break;
        case "durable_object_namespace": {
          if (binding.scriptName !== undefined && binding.scriptName !== worker.name) {
            return yield* new CrossWorkerObjectRefused({
              worker: worker.id,
              binding: binding.name,
              scriptName: binding.scriptName,
              message:
                `Worker '${worker.id}' binds '${binding.name}' to Durable Object class '${binding.className}' in Worker '${binding.scriptName}'. ` +
                `sproutd runs a Durable Object only in the app whose module declares its class: move the class into this Worker, or host both Workers on a Workerd pool.`,
            });
          }
          durableObjectBindings.push({ name: binding.name, class_name: binding.className });
          if (!classes.has(binding.className)) {
            classes.set(binding.className, binding.storage !== "legacy-kv");
          }
          break;
        }
        case "kv_namespace":
          kvNamespaces.push({ binding: binding.name, id: binding.namespace });
          break;
        case "d1":
          d1Databases.push({
            binding: binding.name,
            database_name: binding.database,
            database_id: binding.database,
          });
          // The pool applies D1 migrations by wrapping the Worker's generated
          // entry; an external Worker keeps its own entry, so its migrations
          // would silently never run.
          if (worker.external && binding.migrations !== undefined) {
            warnings.push(
              `Worker '${worker.id}' is external (it keeps its own entry), so the D1 migrations of ` +
                `'${binding.name}' in ${binding.migrations.dir} are never applied on sproutd, and a new ` +
                `migration does not redeploy it. Apply them from the Worker itself, or drop \`external\`.`,
            );
          }
          break;
        case "r2_bucket":
          r2Buckets.push({ binding: binding.name, bucket_name: binding.bucket });
          break;
        case "queue":
          queueProducers.push({ binding: binding.name, queue: binding.queue });
          break;
        case "workflow":
          return yield* bindingRefused(
            worker,
            binding,
            `sproutd has no Workflow engine: run the work in a Durable Object, or host the Worker on a Workerd pool.`,
          );
        case "analytics_engine":
          analyticsEngineDatasets.push({ binding: binding.name, dataset: binding.name });
          warnings.push(
            `Worker '${worker.id}' binds '${binding.name}' as an Analytics Engine dataset whose sink is '${binding.service}'. ` +
              `sproutd stores the data points in the app's own state, with no SQL API to query them, and forwards none to '${binding.service}': ` +
              `read them in the app, or host the Worker on a Workerd pool.`,
          );
          experimental = true;
          break;
        case "hyperdrive":
          return yield* bindingRefused(
            worker,
            binding,
            `sproutd has no Hyperdrive engine: connect to the database directly from the Worker, or host the Worker on a Workerd pool.`,
          );
        case "memory_cache":
          return yield* bindingRefused(
            worker,
            binding,
            `sproutd has no Memory Cache binding: keep the value in the Durable Object that owns it, or use a KV namespace.`,
          );
        case "ratelimit":
          ratelimits.push({
            name: binding.name,
            namespace_id: binding.namespace,
            simple: { limit: binding.limit, period: binding.period },
          });
          break;
        case "service":
          if (binding.entrypoint !== undefined) {
            return yield* new BindingRefused({
              worker: worker.id,
              binding: binding.name,
              type: binding.type,
              message:
                `Worker '${worker.id}' binds '${binding.name}' to the named entrypoint '${binding.entrypoint}' of Worker '${binding.service}'. ` +
                `sproutd does not serve named entrypoints yet: only the callee's default export is reachable. Call the default export, or host both Workers on a Workerd pool.`,
            });
          }
          if (binding.props !== undefined) {
            return yield* new BindingRefused({
              worker: worker.id,
              binding: binding.name,
              type: binding.type,
              message:
                `Worker '${worker.id}' binds '${binding.name}' to Worker '${binding.service}' with props. ` +
                `sproutd does not serve per-binding props yet: the callee's default export receives no props. Pass the value in the request, or host both Workers on a Workerd pool.`,
            });
          }
          services.push({ binding: binding.name, service: binding.service });
          experimental = true;
          break;
        case "worker_loader":
          return yield* bindingRefused(
            worker,
            binding,
            `sproutd compiles every Worker ahead of time and runs no dynamic code: bundle what the Worker loads into its module.`,
          );
        case "assets":
          assetsBinding = binding.name;
          break;
      }
    }

    if (worker.assets !== undefined) experimental = true;
    else if (assetsBinding !== undefined) {
      return yield* new BindingRefused({
        worker: worker.id,
        binding: assetsBinding,
        type: "assets",
        message:
          `Worker '${worker.id}' binds '${assetsBinding}' as an assets binding, and has no assets directory to serve. ` +
          `Set \`assets\` on the Worker, so the pool can copy the directory beside the wrangler file.`,
      });
    }

    const newSqliteClasses = [...classes.entries()]
      .filter(([, sqlite]) => sqlite)
      .map(([className]) => className)
      .sort();
    const newClasses = [...classes.entries()]
      .filter(([, sqlite]) => !sqlite)
      .map(([className]) => className)
      .sort();

    const consumers = worker.queueConsumers.map(queueConsumerOf);
    const queues =
      queueProducers.length === 0 && consumers.length === 0
        ? undefined
        : {
            ...(queueProducers.length === 0 ? {} : { producers: queueProducers }),
            ...(consumers.length === 0 ? {} : { consumers }),
          };

    const config: WranglerConfig = {
      name: worker.name,
      main: options.mainPath,
      compatibility_date: worker.compatibility.date,
      compatibility_flags: worker.compatibility.flags,
      dev: { port: options.port },
      ...(Object.keys(vars).length === 0 ? {} : { vars }),
      ...(durableObjectBindings.length === 0
        ? {}
        : { durable_objects: { bindings: durableObjectBindings } }),
      ...(classes.size === 0
        ? {}
        : {
            migrations: [
              {
                // A compile starts fresh: sproutd creates a class on first use
                // and keeps no migration history to tag after.
                tag: "v1",
                ...(newSqliteClasses.length === 0 ? {} : { new_sqlite_classes: newSqliteClasses }),
                ...(newClasses.length === 0 ? {} : { new_classes: newClasses }),
              },
            ],
          }),
      ...(kvNamespaces.length === 0 ? {} : { kv_namespaces: kvNamespaces }),
      ...(d1Databases.length === 0 ? {} : { d1_databases: d1Databases }),
      ...(r2Buckets.length === 0 ? {} : { r2_buckets: r2Buckets }),
      ...(queues === undefined ? {} : { queues }),
      ...(services.length === 0 ? {} : { services }),
      ...(worker.assets === undefined
        ? {}
        : {
            assets: {
              // The pool copies the Worker's assets directory here, beside
              // this file: an absolute deploy-machine path means nothing on
              // the box.
              directory: ASSETS_DIR,
              ...(assetsBinding === undefined ? {} : { binding: assetsBinding }),
              ...(worker.assets.htmlHandling === undefined
                ? {}
                : { html_handling: worker.assets.htmlHandling }),
              ...(worker.assets.notFoundHandling === undefined
                ? {}
                : { not_found_handling: worker.assets.notFoundHandling }),
              ...(worker.assets.runWorkerFirst === undefined
                ? {}
                : { run_worker_first: worker.assets.runWorkerFirst }),
            },
          }),
      ...(worker.crons.length === 0 ? {} : { triggers: { crons: worker.crons } }),
      ...(analyticsEngineDatasets.length === 0
        ? {}
        : { analytics_engine_datasets: analyticsEngineDatasets }),
      ...(ratelimits.length === 0 ? {} : { ratelimits }),
      // The names only: the build declares them as the app's environment, and
      // `serve` fills them from `secrets.env` on the box.
      ...(secretNames.length === 0 ? {} : { secrets: { required: [...secretNames].sort() } }),
    };

    return { config, secretNames, experimental, warnings };
  });

/** The KV, D1 or R2 name a binding shares, and the binding kind it is. */
const dataOf = (binding: WorkerBinding): { type: string; name: string } | undefined => {
  switch (binding.type) {
    case "kv_namespace":
      return { type: binding.type, name: binding.namespace };
    case "d1":
      return { type: binding.type, name: binding.database };
    case "r2_bucket":
      return { type: binding.type, name: binding.bucket };
    default:
      return undefined;
  }
};

/** The data's kind in a refusal's message. */
const dataLabel = (type: string) =>
  type === "kv_namespace" ? "KV namespace" : type === "d1" ? "D1 database" : "R2 bucket";

/**
 * Check the Workers of one pool together: a KV, D1 or R2 name bound by two
 * Workers is refused, because sproutd keeps each app's data private to it
 * while workerd shares it by name; and a queue bound by two Workers is
 * refused, because sproutd keeps every queue private to its app, so a
 * producer in one Worker and a consumer in another would never deliver.
 * The refusal names the data or the queue and both Workers.
 */
export const checkPool = (
  workers: ReadonlyArray<WorkerDescription>,
): Effect.Effect<void, SproutdRefusal> =>
  Effect.gen(function* () {
    const seen = new Map<string, { type: string; dataName: string; workers: Set<string> }>();
    for (const worker of workers) {
      for (const binding of worker.bindings) {
        const data = dataOf(binding);
        if (data === undefined) continue;
        const key = `${data.type}:${data.name}`;
        const entry = seen.get(key) ?? {
          type: data.type,
          dataName: data.name,
          workers: new Set<string>(),
        };
        entry.workers.add(worker.id);
        seen.set(key, entry);
      }
    }
    // Sorted, so a pool with two conflicts always reports the same one.
    const conflicts = [...seen.entries()]
      .filter(([, entry]) => entry.workers.size > 1)
      .sort(([left], [right]) => left.localeCompare(right));
    for (const [, conflict] of conflicts) {
      const names = [...conflict.workers].sort();
      return yield* new SharedDataRefused({
        type: conflict.type,
        dataName: conflict.dataName,
        workers: names,
        message:
          `Workers ${names.map((name) => `'${name}'`).join(" and ")} both bind the ${dataLabel(conflict.type)} '${conflict.dataName}'. ` +
          `sproutd keeps each app's KV, D1 and R2 data private to it, so the two would not see each other's data: ` +
          `give '${conflict.dataName}' to one of them and call it through a service binding, or host both Workers on a Workerd pool.`,
      });
    }
    // Only the names reach the build (`queues.producers`), and sproutd keeps
    // every queue private to its app: where one Worker sends and another
    // consumes, the messages are quietly lost.
    const queues = new Map<string, { producers: Set<string>; consumers: Set<string> }>();
    for (const worker of workers) {
      const sides: ReadonlyArray<readonly [string, "producers" | "consumers"]> = [
        ...worker.bindings.flatMap((binding) =>
          binding.type === "queue" ? ([[binding.queue, "producers"]] as const) : [],
        ),
        ...worker.queueConsumers.map((consumer) => [consumer.queue, "consumers"] as const),
      ];
      for (const [queue, side] of sides) {
        const entry = queues.get(queue) ?? {
          producers: new Set<string>(),
          consumers: new Set<string>(),
        };
        entry[side].add(worker.id);
        queues.set(queue, entry);
      }
    }
    // Sorted, so a pool with two conflicts always reports the same one.
    const crossWorkerQueues = [...queues.entries()]
      .filter(([, entry]) => new Set([...entry.producers, ...entry.consumers]).size > 1)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    for (const [queue, entry] of crossWorkerQueues) {
      const producers = [...entry.producers].sort();
      const consumers = [...entry.consumers].sort();
      const involved = [...new Set([...producers, ...consumers])].sort();
      const side = [
        producers.length === 0
          ? undefined
          : `produced by ${producers.map((name) => `'${name}'`).join(", ")}`,
        consumers.length === 0
          ? undefined
          : `consumed by ${consumers.map((name) => `'${name}'`).join(", ")}`,
      ]
        .filter((part) => part !== undefined)
        .join(" and ");
      return yield* new CrossWorkerQueueRefused({
        queue,
        producers,
        consumers,
        message:
          `Workers ${involved.map((name) => `'${name}'`).join(" and ")} bind the queue '${queue}', ${side}. ` +
          `sproutd keeps every queue private to its app, so a message sent in one Worker never reaches another: ` +
          `keep the queue and everything that uses it in one Worker, or host both Workers on a Workerd pool.`,
      });
    }
  });
