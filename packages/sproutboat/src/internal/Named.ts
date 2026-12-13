/**
 * Resources that are a name and nothing else. Sproutboat creates a KV
 * namespace, a bucket, a database or a queue when a Worker that binds it is
 * deployed, and keeps its data private to that app. The resource gives the name
 * an owner in the stack, so it is stable across deploys.
 *
 * @internal
 */
import { createPhysicalName } from "alchemy/PhysicalName";
import * as Effect from "effect/Effect";

/**
 * The name a resource keeps: the one it was given, else the one it already
 * has, else a new one from its stack, stage and logical id.
 */
export const resolveName = (input: {
  readonly id: string;
  readonly given: string | undefined;
  readonly current: string | undefined;
}) =>
  input.given !== undefined
    ? Effect.succeed(input.given)
    : input.current !== undefined
      ? Effect.succeed(input.current)
      : createPhysicalName({ id: input.id, lowercase: true, maxLength: 63 });
