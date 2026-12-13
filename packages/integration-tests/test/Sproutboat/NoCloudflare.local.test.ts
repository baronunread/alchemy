import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Sproutboat from "@alchemy.run/sproutboat";
import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import CounterApi from "./fixtures/counter.ts";
import EffectStorage from "./fixtures/effect-storage.ts";
import { fetchUntil } from "./Http.ts";
import { resourceTypesOf } from "./Types.ts";

// A stack of Sproutboat resources creates nothing on Cloudflare and needs no Cloudflare credentials. The provider layer below
// has no Cloudflare provider in it, so a Cloudflare resource in the stack would have nowhere to be created, and the sidecar
// that runs the local providers is started without a single `CLOUDFLARE_*` variable or Alchemy profile, whatever the shell
// that runs this suite exports.
const providers = Sproutboat.providers();

const { test } = Test.make({
  providers,
  dev: true,
  sidecar: { omitEnv: ["CLOUDFLARE_", "ALCHEMY_PROFILE"] },
});

// The layer neither provides nor needs anything of Cloudflare's. This is a compile-time check: the file stops type-checking
// when `Sproutboat.providers()` starts depending on a Cloudflare service.
type Provided = Layer.Success<typeof providers>;
type Needed = Layer.Services<typeof providers>;
type CloudflareService = Cloudflare.Providers | Cloudflare.Credentials;
const providesNoCloudflare: [Extract<Provided, CloudflareService>] extends [never] ? true : false =
  true;
const needsNoCloudflare: [Extract<Needed, CloudflareService>] extends [never] ? true : false = true;

// Merging both is what a stack that deploys to both does: it has to type-check, and neither layer replaces the other's providers.
export const sideBySide = () => Layer.mergeAll(Cloudflare.providers(), Sproutboat.providers());

const tags = ["local", "provider:sproutboat", "provider:sproutboat:worker"];

test.provider(
  "a Sproutboat stack with KV, R2, D1, a queue and a Durable Object creates no Cloudflare resource",
  (stack) =>
    Effect.gen(function* () {
      expect(providesNoCloudflare && needsNoCloudflare).toBe(true);
      yield* stack.destroy();

      const deployed = yield* stack.deploy(
        Effect.gen(function* () {
          const storage = yield* EffectStorage;
          const counter = yield* CounterApi;
          return { storage, counter };
        }),
      );

      // Every resource the deploy recorded is a Sproutboat one.
      const types = yield* resourceTypesOf(stack);
      expect(types.length).toBeGreaterThanOrEqual(6);
      expect(types.filter((type) => !type.startsWith("Sproutboat."))).toEqual([]);
      expect(types).toEqual(
        expect.arrayContaining([
          "Sproutboat.Worker",
          "Sproutboat.KV.Namespace",
          "Sproutboat.R2.Bucket",
          "Sproutboat.D1.Database",
          "Sproutboat.Queues.Queue",
        ]),
      );

      // And they work: the Worker reads and writes through the capabilities.
      const url = deployed.storage.url!;
      yield* fetchUntil(`${url}/kv-put/color?value=green`, (text) => text.includes('"ok":true'));
      const read = yield* fetchUntil(`${url}/kv-get/color`, (text) => text.includes('"green"'));
      expect(JSON.parse(read)).toEqual({ value: "green" });

      yield* stack.destroy();
    }),
  { timeout: 240_000, tags },
);
