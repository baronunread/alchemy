import type { ResourceBinding } from "alchemy/Resource";
import { compatibilityDate, toWireBindings } from "../Metadata.ts";
import type { Worker } from "../Worker.ts";
import type { QueueConsumer } from "../WorkerBinding.ts";
import { compatibilityOf } from "./CloudflareBuild.ts";
import type { BundleMetadata } from "./Deploy.ts";

type WorkerProps = Worker["Props"];
type WorkerBindings = readonly ResourceBinding<Worker["Binding"]>[];

/** Merge the env the bindings contribute (`binding.data.env`) into `props.env`. */
export const withBoundEnv = (props: WorkerProps, bindings: WorkerBindings): WorkerProps => {
  const bound: Record<string, unknown> = {};
  for (const binding of bindings) {
    if ((binding as { action?: string }).action === "delete") continue;
    if (binding.data?.env) Object.assign(bound, binding.data.env);
  }
  return Object.keys(bound).length === 0
    ? props
    : { ...props, env: { ...props.env, ...bound } as WorkerProps["env"] };
};

export const cronsOf = (props: WorkerProps, bindings: WorkerBindings): string[] =>
  Array.from(
    new Set([...bindings.flatMap((b) => b.data?.crons ?? []), ...(props.crons ?? [])]),
  ).sort((a, b) => a.localeCompare(b));

/** The queues this Worker consumes, in the shape of the upload's `queue_consumers`. */
export const queueConsumersOf = (bindings: WorkerBindings): Array<Record<string, unknown>> =>
  bindings
    .flatMap((b) => b.data?.queueConsumers ?? [])
    .map((consumer: QueueConsumer) => ({
      queue: consumer.queue,
      ...(consumer.maxBatchSize !== undefined ? { max_batch_size: consumer.maxBatchSize } : {}),
      ...(consumer.maxBatchTimeout !== undefined
        ? { max_batch_timeout: consumer.maxBatchTimeout }
        : {}),
      ...(consumer.maxRetries !== undefined ? { max_retries: consumer.maxRetries } : {}),
      ...(consumer.retryDelay !== undefined ? { retry_delay: consumer.retryDelay } : {}),
      ...(consumer.deadLetterQueue !== undefined
        ? { dead_letter_queue: consumer.deadLetterQueue }
        : {}),
    }))
    .sort((a, b) => String(a.queue).localeCompare(String(b.queue)));

export const secretNamesOf = (bindings: { type: string; name: string }[]) =>
  bindings
    .filter((b) => b.type === "secret_text")
    .map((b) => b.name)
    .sort((a, b) => a.localeCompare(b));

/**
 * Everything that is uploaded with the code and decides what the app does,
 * as plain data. Its hash is what `diff` compares, so a change to a variable,
 * a binding or the compatibility date plans an update even when the bundle is
 * the same. `local` lowers it for the local dev engine instead of the Cloud
 * (see `toWireBindings`).
 */
export const metadataOf = (params: {
  readonly props: WorkerProps;
  readonly bindings: WorkerBindings;
  readonly project: string;
  readonly local?: boolean;
}) => {
  const props = withBoundEnv(params.props, params.bindings);
  const compatibility = compatibilityOf(params.props);
  const wire = toWireBindings({
    bindings: params.bindings.flatMap((b) => b.data?.bindings ?? []),
    env: props.env,
    project: params.project,
    local: params.local,
  });
  return {
    compatibility: { date: compatibilityDate(compatibility.date), flags: compatibility.flags },
    bindings: wire.bindings,
    unsupported: wire.unsupported,
    durableObjectClasses: wire.durableObjectClasses,
    crons: cronsOf(params.props, params.bindings),
    queueConsumers: queueConsumersOf(params.bindings),
  };
};

export type WorkerMetadata = ReturnType<typeof metadataOf>;

/**
 * The metadata of a Cloudflare script upload for a built Worker: what `metadataOf` lowered, plus the `ALCHEMY_*` variables the
 * Effect runtime reads and the Durable Object migration. The Cloud takes it as a bundle build's metadata and the local dev
 * engine takes the same, so a Worker runs the same in both.
 */
export const bundleMetadataOf = (params: {
  readonly metadata: WorkerMetadata;
  readonly mainModule: string;
  readonly project: string;
  readonly stack: { readonly name: string; readonly stage: string };
}): BundleMetadata => ({
  main_module: params.mainModule,
  compatibility_date: params.metadata.compatibility.date,
  compatibility_flags: params.metadata.compatibility.flags,
  bindings: [
    ...params.metadata.bindings,
    { type: "plain_text", name: "ALCHEMY_PHASE", text: "runtime" },
    { type: "plain_text", name: "ALCHEMY_WORKER_NAME", text: params.project },
    { type: "plain_text", name: "ALCHEMY_STACK_NAME", text: params.stack.name },
    { type: "plain_text", name: "ALCHEMY_STAGE", text: params.stack.stage },
  ],
  ...(params.metadata.durableObjectClasses.length > 0
    ? {
        migrations: {
          new_tag: "alchemy:v1",
          new_sqlite_classes: params.metadata.durableObjectClasses,
        },
      }
    : {}),
  ...(params.metadata.crons.length > 0 ? { triggers: { crons: params.metadata.crons } } : {}),
  ...(params.metadata.queueConsumers.length > 0
    ? { queue_consumers: params.metadata.queueConsumers }
    : {}),
});
