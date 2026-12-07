/**
 * Marks a part of the pool the scaffold declares and a later change implements.
 * Nothing the pool ships should raise it. Not re-exported from the package root.
 *
 * @internal
 */
import * as Data from "effect/Data";

/**
 * A part of the pool the scaffold declares but a later change implements.
 * Nothing the pool ships raises it: it marks a stub.
 */
export class NotImplemented extends Data.TaggedError("Sproutd.NotImplemented")<{
  /** The stub's name. */
  readonly what: string;
  readonly message: string;
}> {}

/** The error of a stub: dies with {@link NotImplemented} naming `what`. */
export const notImplemented = (what: string) =>
  new NotImplemented({ what, message: `${what} is not implemented yet.` });
