import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { storeRemovedWarning } from "../internal/Leftover.ts";
import { resolveName } from "../internal/Named.ts";
import type { Providers } from "../Providers.ts";

export interface QueueProps {}

export interface Queue extends Resource<
  "Sproutboat.Queues.Queue",
  QueueProps,
  {
    /** The queue's name, from the stack, stage and logical id. */
    queueName: string;
  },
  never,
  Providers
> {}

/**
 * A queue on Sproutboat Cloud: Workers send messages to it, and the Worker
 * that consumes it receives them in batches.
 *
 * A queue is a binding. Sproutboat stores queues per app, under the binding's
 * name, so the resource creates nothing on its own, and
 * the Worker that sends to a queue is the Worker that consumes it.
 * Consume it where you bind it, with `consumeQueueMessages` in an Effect
 * Worker or the `consumes` prop of a Worker written without Effect.
 *
 * A destroy deletes the app, not this data, and there is no API to delete it yet. It stays under
 * the app's name and the binding's name and counts toward the team's storage limit. A Worker
 * with a fixed `name` reads it again when deployed again; one with a generated name starts
 * empty. Renaming the binding, or the Worker's `name`, starts empty too.
 *
 * ### Creating a queue
 * **Example:** A queue of jobs
 * ```typescript
 * export const Jobs = Sproutboat.Queues.Queue("Jobs");
 * ```
 *
 * ### Sending messages
 * **Example:** From a Worker
 * ```typescript
 * const jobs = yield* Sproutboat.Queues.WriteQueue(Jobs);
 * yield* jobs.send({ kind: "resize", key: "photo.png" });
 * ```
 *
 * ### Consuming messages
 * **Example:** In the same Worker
 * ```typescript
 * yield* Sproutboat.Queues.consumeQueueMessages<Job>(Jobs, { batchSize: 10 }, (messages) =>
 *   messages.pipe(Stream.runForEach((message) => handle(message.body))),
 * );
 * ```
 *
 * @resource
 * @product Queues
 * @category Messaging
 */
export const Queue = Resource<Queue>("Sproutboat.Queues.Queue");

export const QueueProvider = () =>
  Provider.succeed(Queue, {
    stables: ["queueName"],
    reconcile: ({ id, output }) =>
      resolveName({ id, given: undefined, current: output?.queueName }).pipe(
        Effect.map((queueName) => ({ queueName })),
      ),
    delete: ({ id }) => storeRemovedWarning("Queue", id),
  });
