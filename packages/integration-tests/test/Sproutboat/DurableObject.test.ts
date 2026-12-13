import * as Sproutboat from "@alchemy.run/sproutboat";
import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Api from "@distilled.cloud/sproutboat";
import * as Effect from "effect/Effect";
import { assertTestTeam, fromEnv } from "./Env.ts";
import CounterApi from "./fixtures/counter.ts";
import { fetchUntil } from "./Http.ts";
import { resourceTypesOf } from "./Types.ts";

const { test } = Test.make({ providers: Sproutboat.providers() });

const tags = ["provider:sproutboat", "provider:sproutboat:worker", "live"];

// Credentials come from the environment only (see Env.ts).
const live = test.provider.skipIf(!fromEnv);

/**
 * An Effect-native Worker with a Durable Object deploys unchanged: Alchemy's
 * own bundle and `durable_object_namespace` bindings reach the app, and the
 * object keeps its SQL storage between requests.
 *
 * The fixture declares its own Worker class, so the app takes the engine's
 * generated name (stack, logical id, stage and instance suffix) rather than an
 * explicit `alchemy-live-*` one; it is unique per deploy, and deleted in the
 * `finally` path like the rest of the suite.
 */
live(
  "an Effect Worker with a Durable Object deploys and counts hits",
  (stack) =>
    Effect.gen(function* () {
      yield* assertTestTeam;
      yield* stack.destroy();
      let project: string | undefined;
      yield* Effect.gen(function* () {
        const worker = yield* stack.deploy(CounterApi);
        project = worker.workerName;
        const first = yield* fetchUntil(`${worker.url}/hit`, (text) => text.includes('"n":1'));
        expect(JSON.parse(first)).toEqual({ n: 1 });
        const second = yield* fetchUntil(`${worker.url}/hit`, (text) => text.includes('"n":2'));
        expect(JSON.parse(second)).toEqual({ n: 2 });

        // The stack holds Sproutboat resources only: nothing was created on Cloudflare.
        const types = yield* resourceTypesOf(stack);
        expect(types).toContain("Sproutboat.Worker");
        expect(types.filter((type) => !type.startsWith("Sproutboat."))).toEqual([]);

        const deployed = yield* Api.getApp({ project: worker.workerName });
        expect(deployed.spec?.bindings?.map((b) => b.kind)).toContain("do");
      }).pipe(Effect.ensuring(stack.destroy().pipe(Effect.orDie)));

      // Delete returns once the app is gone (the `finally` path deleted it).
      const gone = yield* Api.getApp({ project: project! }).pipe(Effect.flip);
      expect(gone._tag).toEqual("NotFound");
    }),
  { timeout: 120_000, tags, retry: 0 },
);
