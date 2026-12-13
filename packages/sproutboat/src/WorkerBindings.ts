import type * as cf from "@cloudflare/workers-types";
import * as Output from "alchemy/Output";
import { isResourceOfType } from "alchemy/Resource";
import * as DurationUtil from "alchemy/Util/Duration";
import { isYieldableEffectLike } from "alchemy/Util/effect";
import * as Config from "effect/Config";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import type * as Redacted from "effect/Redacted";
import type { Database } from "./D1/Database.ts";
import type { DurableObjectLike } from "./DurableObject.ts";
import type { Namespace } from "./KV/Namespace.ts";
import type { Providers } from "./Providers.ts";
import type { MessagesProps } from "./Queues/EventSource.ts";
import type { Queue } from "./Queues/Queue.ts";
import type { Bucket } from "./R2/Bucket.ts";
import type { Worker } from "./Worker.ts";
import type { WorkerBinding } from "./WorkerBinding.ts";
import { WorkerTypeId } from "./WorkerRuntime.ts";

/** What a plain Worker's `bindings` may name. */
export type WorkerBindingResource =
  | Namespace
  | Bucket
  | Database
  | Queue
  | Worker
  | DurableObjectLike<any>;

/** A declaration in a plain Worker's `env`: the resource, or an Effect of it. */
export type WorkerBindingDeclaration =
  | WorkerBindingResource
  | Effect.Effect<WorkerBindingResource, never, Providers>;

/** The declarations of a plain Worker's `env`, by the name its module reads. */
export type WorkerBindingProps = { [name in string]: WorkerBindingDeclaration };

/**
 * The `env` a plain Worker's module is handed, from the Worker it was
 * declared as: each resource as the Workers runtime's own client for it, and each value
 * as it is written (`Config` and `Redacted` values as strings).
 *
 * @example
 * ```typescript
 * export const Legacy = Sproutboat.Worker("Legacy", {
 *   main: "./src/worker.ts",
 *   env: { SESSIONS: Sessions, GREETING: "hello" },
 * });
 * export type Env = Sproutboat.InferEnv<typeof Legacy>;
 * ```
 */
export type InferEnv<W> =
  W extends Effect.Effect<infer A, infer _E, infer _R>
    ? InferEnv<A>
    : W extends { readonly "~alchemy/WorkerEnv": infer Env }
      ? InferEnv<Env>
      : { [name in keyof W]: NativeBinding<W[name]> };

type NativeBinding<T> =
  T extends Config.Config<any>
    ? string
    : T extends Effect.Effect<infer A, any, any>
      ? NativeBinding<A>
      : T extends Namespace
        ? cf.KVNamespace
        : T extends Bucket
          ? cf.R2Bucket
          : T extends Database
            ? cf.D1Database
            : T extends Queue
              ? cf.Queue
              : T extends DurableObjectLike<any>
                ? cf.DurableObjectNamespace<Exclude<T["Shape"], undefined>>
                : T extends Worker
                  ? cf.Fetcher
                  : T extends Redacted.Redacted<any>
                    ? string
                    : T;

/** A plain Worker's `env` named something Sproutboat has no binding for. */
export class UnsupportedBinding extends Data.TaggedError("Sproutboat.UnsupportedBinding")<{
  readonly message: string;
}> {}

const is = <R>(type: string, value: unknown): value is R => isResourceOfType(value, type);

// Not imported from `DurableObject.ts`, which is built from the Worker this
// module is part of.
const isDurableObjectLike = (value: unknown): value is DurableObjectLike =>
  typeof value === "object" &&
  value !== null &&
  (value as { kind?: unknown }).kind === "Sproutboat.DurableObject";

/** The binding a `bindings` entry is, by the kind of thing it names. */
const bindingOf = (worker: Worker, name: string, value: unknown) => {
  if (is<Namespace>("Sproutboat.KV.Namespace", value)) {
    return Effect.succeed({ type: "kv_namespace", name });
  }
  if (is<Bucket>("Sproutboat.R2.Bucket", value)) {
    return Effect.succeed({ type: "r2_bucket", name });
  }
  if (is<Database>("Sproutboat.D1.Database", value)) {
    return Effect.succeed({
      type: "d1",
      name,
      database: value.databaseName,
      migrations: value.migrations,
    });
  }
  if (is<Queue>("Sproutboat.Queues.Queue", value)) {
    return Effect.succeed({ type: "queue", name, queue: value.queueName });
  }
  if (is<Worker>(WorkerTypeId, value)) {
    return Effect.succeed({ type: "service", name, service: value.workerName });
  }
  if (isDurableObjectLike(value)) {
    return Effect.succeed({
      type: "durable_object_namespace",
      name,
      className: value.className ?? value.name,
      scriptName: value.scriptName,
      storage: value.storage,
    });
  }
  return Effect.fail(
    new UnsupportedBinding({
      message:
        `Sproutboat.Worker '${worker.LogicalId}' binds '${name}' to something Sproutboat has no binding ` +
        `for. A binding is a Sproutboat KV Namespace, R2 Bucket, D1 Database, Queue, Worker, or ` +
        `Durable Object class.`,
    }),
  );
};

const isDeclaration = (value: unknown): value is WorkerBindingDeclaration =>
  // A resource's attribute is a value the Worker is passed, not a binding.
  !Output.isOutput(value) &&
  (isDurableObjectLike(value) ||
    is<Namespace>("Sproutboat.KV.Namespace", value) ||
    is<Bucket>("Sproutboat.R2.Bucket", value) ||
    is<Database>("Sproutboat.D1.Database", value) ||
    is<Queue>("Sproutboat.Queues.Queue", value) ||
    is<Worker>(WorkerTypeId, value) ||
    (isYieldableEffectLike(value) && !Config.isConfig(value)));

/**
 * Split a plain Worker's `env` into the values the Worker is passed as they are
 * and the declarations it binds, with the Durable Object classes the
 * Worker's own module exports: the classes its `env` names without another
 * Worker's name.
 */
export const splitWorkerEnv = (env: Record<string, unknown> | undefined) => {
  const values: Record<string, unknown> = {};
  const declarations: WorkerBindingProps = {};
  const classes = new Set<string>();
  for (const [name, value] of Object.entries(env ?? {})) {
    if (!isDeclaration(value)) {
      values[name] = value;
      continue;
    }
    declarations[name] = value;
    if (isDurableObjectLike(value) && value.scriptName === undefined) {
      classes.add(value.className ?? value.name);
    }
  }
  return { values, declarations, classes: [...classes].sort() };
};

/**
 * Record the declarations of a plain Worker's `env` on it, and the queues it
 * consumes. An Effect Worker binds through capabilities in its Construction
 * phase; a plain one has no phase to run, so its `env` names what its module
 * is handed.
 */
export const bindWorkerBindings = (
  worker: Worker,
  bindings: WorkerBindingProps | undefined,
  consumes?: { readonly [binding: string]: MessagesProps | true },
) =>
  Effect.gen(function* () {
    const queues: Record<string, string> = {};
    for (const [name, entry] of Object.entries(bindings ?? {})) {
      const value = isYieldableEffectLike(entry)
        ? yield* entry as Effect.Effect<WorkerBindingResource, never, Providers>
        : entry;
      const binding = (yield* bindingOf(worker, name, value)) as WorkerBinding;
      if (binding.type === "queue") queues[name] = binding.queue;
      yield* worker.bind(`Binding(${name})`, { bindings: [binding] });
    }
    for (const [name, settings] of Object.entries(consumes ?? {})) {
      const queue = queues[name];
      if (queue === undefined) {
        return yield* new UnsupportedBinding({
          message: `Sproutboat.Worker '${worker.LogicalId}' consumes '${name}', which is not a Queue in its \`env\`.`,
        });
      }
      const props = settings === true ? {} : settings;
      const deadLetterQueue =
        typeof props.deadLetterQueue === "string"
          ? props.deadLetterQueue
          : props.deadLetterQueue?.queueName;
      yield* worker.bind(`Consumer(${name})`, {
        queueConsumers: [
          {
            queue,
            maxBatchSize: props.batchSize,
            maxBatchTimeout: DurationUtil.toSeconds(props.maxWaitTime),
            maxRetries: props.maxRetries,
            retryDelay: DurationUtil.toSeconds(props.retryDelay),
            deadLetterQueue,
          },
        ],
      });
    }
  }).pipe(Effect.orDie);
