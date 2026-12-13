import * as Sproutboat from "@alchemy.run/sproutboat";
import type * as Effect from "effect/Effect";

/** A second Worker, as the Workers that call it see it: its methods, without its implementation. */
export class Backend extends Sproutboat.Worker<
  Backend,
  { greet: (name: string) => Effect.Effect<string> }
>()("Backend") {}
