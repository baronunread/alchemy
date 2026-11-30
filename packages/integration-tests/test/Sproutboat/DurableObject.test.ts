import * as Sproutboat from "@alchemy.run/sproutboat";
import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Api from "@distilled.cloud/sproutboat";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import CounterApi from "./fixtures/counter.ts";
import { fetchUntil } from "./Http.ts";

const { test } = Test.make({ providers: Sproutboat.providers() });

const tags = ["provider:sproutboat", "provider:sproutboat:worker", "live"];

const waitUntilGone = (project: string) =>
  Api.getApp({ project }).pipe(
    Effect.as("found" as const),
    Effect.catchTag("NotFound", () => Effect.succeed("gone" as const)),
    Effect.repeat({
      schedule: Schedule.spaced("1 second"),
      until: (status) => status === "gone",
      times: 30,
    }),
  );

/**
 * An Effect-native Worker with a Durable Object deploys unchanged: Alchemy's
 * own bundle and `durable_object_namespace` bindings reach the app, and the
 * object keeps its SQL storage between requests.
 */
test.provider(
  "an Effect Worker with a Durable Object deploys and counts hits",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();

      const worker = yield* stack.deploy(
        Effect.gen(function* () {
          return yield* CounterApi;
        }),
      );
      const first = yield* fetchUntil(`${worker.url}/hit`, (text) => text.includes('"n":1'));
      expect(JSON.parse(first)).toEqual({ n: 1 });
      const second = yield* fetchUntil(`${worker.url}/hit`, (text) => text.includes('"n":2'));
      expect(JSON.parse(second)).toEqual({ n: 2 });

      const app = yield* Api.getApp({ project: worker.workerName });
      expect(app.spec?.bindings?.map((b) => b.kind)).toContain("do");

      yield* stack.destroy();
      expect(yield* waitUntilGone(worker.workerName)).toEqual("gone");
    }),
  { timeout: 600_000, tags },
);
