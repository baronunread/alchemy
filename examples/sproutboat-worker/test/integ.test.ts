import { expect } from "bun:test";
import * as Sproutboat from "@alchemy.run/sproutboat";
import * as Test from "@alchemy.run/test/Bun";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import Stack from "../alchemy.run.ts";

const { test, beforeAll, afterAll, deploy, destroy } = Test.make({
  providers: Sproutboat.providers(),
});

const stack = beforeAll(deploy(Stack), { timeout: 600_000 });
afterAll.skipIf(!!process.env.NO_DESTROY)(destroy(Stack), { timeout: 600_000 });

// A new app can answer 404 or 502 for a moment after the host applied it.
const get = (url: string) =>
  Effect.tryPromise(() =>
    fetch(url).then(async (r) => ({ status: r.status, body: await r.text() })),
  ).pipe(
    Effect.repeat({
      schedule: Schedule.spaced("2 seconds"),
      until: ({ status }) => status === 200,
      times: 30,
    }),
  );

test(
  "serves the greeting and counts hits in a Durable Object",
  Effect.gen(function* () {
    const { url } = yield* stack;
    expect((yield* get(url)).body).toBe("hello from Alchemy");
    const first = JSON.parse((yield* get(`${url}/hit`)).body);
    const second = JSON.parse((yield* get(`${url}/hit`)).body);
    expect(second.n).toBe(first.n + 1);
  }),
);
