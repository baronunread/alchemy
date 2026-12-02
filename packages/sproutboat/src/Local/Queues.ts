import { localAccountId } from "@alchemy.run/cloudflare/LocalAccount";
import { generateLocalId, isLiveId } from "@alchemy.run/cloudflare/LocalRuntime";
import { Consumer } from "@alchemy.run/cloudflare/Queues/Consumer";
import { Queue } from "@alchemy.run/cloudflare/Queues/Queue";
import { isResolved } from "alchemy/Diff";
import * as RpcProvider from "alchemy/Local/RpcProvider";
import { createPhysicalName } from "alchemy/PhysicalName";
import * as Effect from "effect/Effect";
import * as MutableHashMap from "effect/MutableHashMap";
import * as Option from "effect/Option";
import { SproutboatLocalDevUnavailable } from "./Engine.ts";
import { SproutboatLocalState } from "./State.ts";
import { LOCAL_PROVIDERS_URL } from "./Url.ts";

const createQueueName = (id: string, name: string | undefined) =>
  Effect.gen(function* () {
    if (name) return name;
    return (yield* createPhysicalName({ id, maxLength: 63 })).toLowerCase();
  });

// What Cloudflare reports for a queue nobody configured. The engine's queues have a name and consumers; retention, delivery
// delay and pausing are not simulated, so a Queue resource carries them as declared and the engine ignores them.
const DEFAULTS = { messageRetentionPeriod: 345600, deliveryDelay: 0, deliveryPaused: false };

/**
 * The local `Cloudflare.Queues.Queue` under `alchemy dev` on Sproutboat's engine: an in-memory row with a `dev:` id. The queue
 * itself lives in the broker of the Worker that binds it (queues are per Worker there), created on first use; the row is what
 * the Worker provider reads to wire consumers.
 */
export const QueueProviderLocal = () =>
  RpcProvider.effect(
    Queue,
    LOCAL_PROVIDERS_URL,
    Effect.gen(function* () {
      const state = yield* SproutboatLocalState;
      const attributes = (
        props: Queue["Props"],
        queueName: string,
        queueId: string,
        accountId: string,
      ): Queue["Attributes"] => ({
        queueId,
        queueName,
        accountId,
        jurisdiction: props.jurisdiction,
        messageRetentionPeriod: props.messageRetentionPeriod ?? DEFAULTS.messageRetentionPeriod,
        deliveryDelay: props.deliveryDelay ?? DEFAULTS.deliveryDelay,
        deliveryPaused: props.deliveryPaused ?? DEFAULTS.deliveryPaused,
      });
      return {
        stables: ["accountId"],
        diff: Effect.fn(function* ({ id, olds = {}, news = {}, output }) {
          const accountId = yield* localAccountId;
          if (!output?.queueId) return { action: "update" } as const;
          // A real id on a local row is a queue a live run created: replace it with a local one.
          if (isLiveId(output.queueId)) return { action: "replace" } as const;
          if (!isResolved(news)) return undefined;
          const name = yield* createQueueName(id, news.name);
          const oldName = output.queueName ?? (yield* createQueueName(id, olds.name));
          if (
            name !== oldName ||
            output.accountId !== accountId ||
            output.jurisdiction !== news.jurisdiction
          ) {
            return { action: "replace" } as const;
          }
          const next = attributes(news, name, output.queueId, accountId);
          if (
            next.messageRetentionPeriod !== output.messageRetentionPeriod ||
            next.deliveryDelay !== output.deliveryDelay ||
            next.deliveryPaused !== output.deliveryPaused
          ) {
            return { action: "update" } as const;
          }
          // A noop never reconciles, so the registry (empty after a restart of the sidecar) is refilled here.
          MutableHashMap.set(state.queues, output.queueId, output);
          return { action: "noop" } as const;
        }),
        read: Effect.fn(function* ({ output }) {
          if (!output?.queueId) return undefined;
          return MutableHashMap.get(state.queues, output.queueId).pipe(Option.getOrUndefined);
        }),
        reconcile: Effect.fn(function* ({ id, news = {}, output }) {
          const accountId = yield* localAccountId;
          const queue = attributes(
            news,
            yield* createQueueName(id, news.name),
            output?.queueId && !isLiveId(output.queueId) ? output.queueId : generateLocalId(),
            output?.accountId ?? accountId,
          );
          MutableHashMap.set(state.queues, queue.queueId, queue);
          return queue;
        }),
        delete: Effect.fn(function* ({ output }) {
          MutableHashMap.remove(state.queues, output.queueId);
        }),
      };
    }),
  );

/**
 * The local `Cloudflare.Queues.Consumer`: registers the consumer for the Worker provider, then rebuilds the Worker it names so
 * the consumer is wired in (the engine bakes a Worker's consumers into its build). A queue bound by another Worker than the
 * consumer is not supported: the engine keeps a queue per Worker.
 */
export const ConsumerProviderLocal = () =>
  RpcProvider.effect(
    Consumer,
    LOCAL_PROVIDERS_URL,
    Effect.gen(function* () {
      const state = yield* SproutboatLocalState;
      const restartScripts = (scriptNames: ReadonlyArray<string>) =>
        Effect.forEach(
          scriptNames,
          (scriptName) =>
            MutableHashMap.get(state.workerRestarts, scriptName).pipe(
              Option.match({ onNone: () => Effect.void, onSome: (restart) => restart }),
            ),
          { discard: true },
        );
      return {
        list: () => Effect.sync(() => Array.from(MutableHashMap.values(state.queueConsumers))),
        diff: Effect.fn(function* ({ news, output }) {
          if (!output) return { action: "update" } as const;
          if (isLiveId(output.consumerId)) return { action: "replace" } as const;
          if (!isResolved(news)) return undefined;
          if (isLiveId(news.queueId)) {
            return yield* new SproutboatLocalDevUnavailable({
              reason: "remote-queue",
              message:
                "A Queue piped through `Alchemy.remote()` cannot be consumed from Sproutboat local dev: the engine serves local queues only.",
            });
          }
          const accountId = yield* localAccountId;
          if (output.queueId !== news.queueId || output.accountId !== accountId)
            return { action: "replace" } as const;
          if (
            JSON.stringify(output.settings ?? {}) !== JSON.stringify(news.settings ?? {}) ||
            output.scriptName !== news.scriptName ||
            output.deadLetterQueue !== news.deadLetterQueue
          ) {
            return { action: "update" } as const;
          }
          MutableHashMap.set(state.queueConsumers, output.consumerId, output);
          return { action: "noop" } as const;
        }),
        read: Effect.fn(function* ({ output }) {
          if (!output?.consumerId) return undefined;
          return MutableHashMap.get(state.queueConsumers, output.consumerId).pipe(
            Option.getOrUndefined,
          );
        }),
        reconcile: Effect.fn(function* ({ news, output }) {
          if (isLiveId(news.queueId)) {
            return yield* new SproutboatLocalDevUnavailable({
              reason: "remote-queue",
              message:
                "A Queue piped through `Alchemy.remote()` cannot be consumed from Sproutboat local dev: the engine serves local queues only.",
            });
          }
          const accountId = yield* localAccountId;
          const consumer: Consumer["Attributes"] = {
            consumerId:
              output?.consumerId && !isLiveId(output.consumerId)
                ? output.consumerId
                : generateLocalId(),
            queueId: news.queueId,
            scriptName: news.scriptName,
            deadLetterQueue: news.deadLetterQueue,
            accountId,
            settings: news.settings,
            queueName: undefined,
            pullConsumerId: undefined,
          };
          MutableHashMap.set(state.queueConsumers, consumer.consumerId, consumer);
          yield* restartScripts(
            output && output.scriptName !== consumer.scriptName
              ? [output.scriptName, consumer.scriptName]
              : [consumer.scriptName],
          );
          return consumer;
        }),
        delete: Effect.fn(function* ({ output }) {
          MutableHashMap.remove(state.queueConsumers, output.consumerId);
          yield* restartScripts([output.scriptName]);
        }),
      };
    }),
  );
