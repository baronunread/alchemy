import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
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
 * GET `url` until it answers 200 and `accept` takes the body, for up to a
 * minute. A new app can answer 404 or 502 for a moment after the host applied
 * it, and a redeploy can serve the old module for a moment.
 */
export const fetchUntil = (url: string, accept: (body: string) => boolean) =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient;
    const failed = (cause: unknown) =>
      new UnexpectedResponse({ url, status: 0, body: `request failed: ${String(cause)}` });
    const response = yield* client.get(url).pipe(Effect.mapError(failed));
    const body = yield* response.text.pipe(Effect.mapError(failed));
    if (response.status !== 200 || !accept(body)) {
      return yield* new UnexpectedResponse({
        url,
        status: response.status,
        body: body.slice(0, 200),
      });
    }
    return body;
  }).pipe(Effect.retry({ schedule: Schedule.spaced("2 seconds"), times: 30 }));
