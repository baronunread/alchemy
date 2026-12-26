import * as Effect from "effect/Effect";

/**
 * Sproutboat Cloud has no API to delete an app's KV, D1, R2, queue or Durable
 * Object data: a delete of the app keeps it, and it counts toward the team's
 * storage limit. These are the warnings a destroy prints, because the provider's
 * delete of a store does nothing and the CLI would otherwise just say `deleted`.
 */

const STORAGE_LABELS: Record<string, string> = {
  kv: "KV",
  d1: "D1",
  r2: "R2",
  queue: "Queue",
  do: "Durable Objects",
};

/** Whether the name was given with `name`, was generated from the stack, or is not known (an account-wide teardown). */
export type NameOrigin = "fixed" | "generated" | "unknown";

/**
 * Where a deleted Worker's app name came from. `olds` holds the props the Worker
 * was deployed with; an account-wide teardown hands over attributes instead, and
 * then nothing is said about whether the name is reused.
 */
export const nameOriginOf = (olds: unknown, workerName: string): NameOrigin => {
  if (typeof olds !== "object" || olds === null || "workerName" in olds) return "unknown";
  const given = (olds as { name?: unknown }).name;
  if (given === undefined) return "generated";
  return given === workerName ? "fixed" : "unknown";
};

/**
 * What a destroyed app leaves behind, or `undefined` when it left nothing: the
 * Cloud keeps data only for an app with a KV, D1, R2, queue or Durable Object
 * binding, so one without says nothing. `bindings` is the spec of the app as the
 * Cloud reported it before the delete; without it, whether data stays is not known.
 */
export const leftoverStorageWarning = (input: {
  readonly project: string;
  readonly name: NameOrigin;
  readonly bindings: ReadonlyArray<{ readonly kind?: string; readonly name?: string }> | undefined;
}): string | undefined => {
  const stores = (input.bindings ?? [])
    .filter((binding) => binding.kind !== undefined && Object.hasOwn(STORAGE_LABELS, binding.kind))
    .map((binding) => `${STORAGE_LABELS[binding.kind as string]} ${binding.name ?? "?"}`);
  if (input.bindings !== undefined && stores.length === 0) return undefined;
  const data =
    input.bindings === undefined
      ? "If it had KV, D1, R2, queue or Durable Object data, that data stays on Sproutboat Cloud"
      : `Its data stays on Sproutboat Cloud (${[...new Set(stores)].join(", ")})`;
  const reuse =
    input.name === "fixed"
      ? ` An app deployed as "${input.project}" on this team reads it again.`
      : input.name === "generated"
        ? " The name was generated, so a new deploy of this stack makes another app and starts empty."
        : "";
  return `App "${input.project}" is deleted. ${data}: there is no API to delete it.${reuse} It counts toward the team's storage limit.`;
};

/** The line a store's delete prints: it deletes nothing. */
export const storeRemovedWarning = (kind: string, id: string) =>
  Effect.logWarning(
    `${kind} "${id}" is removed from the stack. Sproutboat Cloud has no API to delete its data: it stays under the app that bound it.`,
  );
