import type { Consumer } from "@alchemy.run/cloudflare/Queues/Consumer";
import type { Queue } from "@alchemy.run/cloudflare/Queues/Queue";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as MutableHashMap from "effect/MutableHashMap";

/**
 * What the local Queue and Consumer providers register for the local Worker provider to read when it builds a Worker's metadata:
 * the engine has no queue service of its own to ask, so a Worker's queue consumers are wired in from the stack's `Queue` and
 * `Consumer` resources.
 */
export class SproutboatLocalState extends Context.Service<
  SproutboatLocalState,
  {
    readonly queues: MutableHashMap.MutableHashMap<
      Queue["Attributes"]["queueId"],
      Queue["Attributes"]
    >;
    readonly queueConsumers: MutableHashMap.MutableHashMap<
      Consumer["Attributes"]["consumerId"],
      Consumer["Attributes"]
    >;
    /**
     * Rebuilds a running Worker with the consumers registered now, keyed by script name. A consumer is a sibling resource of the
     * Worker and registers after (or while) the Worker starts; the engine bakes consumers into the build, so a change to them
     * is a rebuild. A no-op until the Worker has served once.
     */
    readonly workerRestarts: MutableHashMap.MutableHashMap<string, Effect.Effect<void>>;
  }
>()("alchemy/sproutboat/LocalState") {}

export const SproutboatLocalStateLive = Layer.succeed(
  SproutboatLocalState,
  SproutboatLocalState.of({
    queues: MutableHashMap.empty(),
    queueConsumers: MutableHashMap.empty(),
    workerRestarts: MutableHashMap.empty(),
  }),
);

let _state: typeof SproutboatLocalStateLive | undefined;
/** One module-memoized reference, so every local provider of a stack build shares one registry. */
export const sproutboatLocalState = () => (_state ??= SproutboatLocalStateLive);
