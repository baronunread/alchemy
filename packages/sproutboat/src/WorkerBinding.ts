/**
 * A binding in a Worker's `env`, as Sproutboat's bundle upload has it.
 * Capabilities record these on their host Worker; the Worker provider lowers
 * them into the metadata of the upload (see `Metadata.ts`).
 *
 * Sproutboat gives an app its own storage per binding name, so a storage
 * binding carries a name and nothing else.
 */
export type WorkerBinding =
  | WorkerBinding.PlainText
  | WorkerBinding.SecretText
  | WorkerBinding.Json
  | WorkerBinding.DurableObjectNamespace
  | WorkerBinding.KVNamespace
  | WorkerBinding.R2Bucket
  | WorkerBinding.D1
  | WorkerBinding.Queue
  | WorkerBinding.Service;

export declare namespace WorkerBinding {
  interface PlainText {
    type: "plain_text";
    name: string;
    text: string;
  }
  interface SecretText {
    type: "secret_text";
    name: string;
    text: string;
  }
  interface Json {
    type: "json";
    name: string;
    /** Any value JSON can hold. */
    json: unknown;
  }
  interface DurableObjectNamespace {
    type: "durable_object_namespace";
    name: string;
    className: string;
    /** The Worker that hosts the class, when it is not this one. Refused: a class belongs to the Worker that exports it. */
    scriptName?: string | undefined;
    /** @default "sqlite" */
    storage?: "sqlite" | "legacy-kv" | undefined;
  }
  interface KVNamespace {
    type: "kv_namespace";
    name: string;
  }
  interface R2Bucket {
    type: "r2_bucket";
    name: string;
  }
  interface D1 {
    type: "d1";
    name: string;
    /** The database's name, which `alchemy dev` names its file by when the database has migrations. */
    database: string;
    /** The migrations the database declared. Applied by `alchemy dev`; refused on Sproutboat Cloud. */
    migrations?: { dir: string; table?: string | undefined } | undefined;
  }
  interface Queue {
    type: "queue";
    name: string;
    /** The queue's name, which a consumer names. */
    queue: string;
  }
  interface Service {
    type: "service";
    name: string;
    /** The name of the app called. */
    service: string;
    /** Refused: Sproutboat Cloud serves a Worker's default export only. */
    entrypoint?: string | undefined;
    /** Refused with `entrypoint`. */
    props?: unknown;
  }
}

/** How a queue's batches are delivered to the Worker that consumes it. */
export interface QueueConsumer {
  /** The queue's name. */
  queue: string;
  maxBatchSize?: number | undefined;
  /** Seconds. */
  maxBatchTimeout?: number | undefined;
  maxRetries?: number | undefined;
  /** Seconds. */
  retryDelay?: number | undefined;
  /** The name of the queue a message goes to once it is out of retries. */
  deadLetterQueue?: string | undefined;
}

/** Data capabilities attach to the Worker they are bound in. */
export interface WorkerBindingContract {
  bindings?: WorkerBinding[];
  env?: Record<string, any>;
  crons?: string[];
  queueConsumers?: QueueConsumer[];
}
