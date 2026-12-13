import type { ScratchStack } from "@alchemy.run/test/Alchemy";
import { isActionState, State } from "alchemy/State/State";
import * as Effect from "effect/Effect";

/** The resource type of every resource a scratch stack's state holds, as the deploy recorded them. */
export const resourceTypesOf = (stack: ScratchStack) =>
  Effect.gen(function* () {
    const state = yield* yield* State;
    const address = { stack: stack.name, stage: stack.stage };
    const fqns = yield* state.list(address);
    const rows = yield* Effect.forEach(fqns, (fqn) => state.get({ ...address, fqn }));
    return rows.flatMap((row) =>
      row === undefined || isActionState(row) ? [] : [row.resourceType],
    );
  }).pipe(Effect.provide(stack.state));
