import { createPhysicalName } from "alchemy/PhysicalName";
import * as Effect from "effect/Effect";
import { UnsupportedWorkerConfig } from "../Errors.ts";
import { APP_NAME_MAX_LENGTH, isValidAppName, toAppName } from "../Metadata.ts";

/** @internal */
export const validateName = (name: string) =>
  isValidAppName(name)
    ? Effect.succeed(name)
    : Effect.fail(
        new UnsupportedWorkerConfig({
          message: `"${name}" is not a Sproutboat app name: use 3 to ${APP_NAME_MAX_LENGTH} lowercase letters, digits and dashes, not starting or ending with a dash.`,
        }),
      );

/**
 * The app name: the Worker's `name`, or one generated from the stack, stage and logical id. The Cloud and `alchemy dev` name an
 * app the same way, so a Worker has one name in both.
 *
 * @internal
 */
export const resolveName = (id: string, name: string | undefined) =>
  (name !== undefined
    ? Effect.succeed(name)
    : createPhysicalName({ id, maxLength: APP_NAME_MAX_LENGTH, lowercase: true }).pipe(
        Effect.map(toAppName),
      )
  ).pipe(Effect.flatMap(validateName));
