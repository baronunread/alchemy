import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";

export class UnexpectedResponse extends Data.TaggedError("UnexpectedResponse")<{
  readonly url: string;
  readonly status: number;
  readonly body: string;
}> {
  override get message() {
    return `${this.url} answered ${this.status}: ${this.body}`;
  }
}

/**
 * Fetch `url` until it answers 200 and `accept` takes the body, for up to two
 * minutes. A new app can answer 404 or 502 for a moment after the host applied
 * it, and a redeploy can serve the old module for a moment.
 */
export const fetchUntil = (url: string, accept: (body: string) => boolean) =>
  Effect.tryPromise({
    try: async () => {
      const response = await fetch(url);
      return { status: response.status, body: await response.text() };
    },
    catch: () => new UnexpectedResponse({ url, status: 0, body: "fetch failed" }),
  }).pipe(
    Effect.flatMap(({ status, body }) =>
      status === 200 && accept(body)
        ? Effect.succeed(body)
        : Effect.fail(new UnexpectedResponse({ url, status, body: body.slice(0, 200) })),
    ),
    Effect.retry({ schedule: Schedule.spaced("2 seconds"), times: 60 }),
  );
