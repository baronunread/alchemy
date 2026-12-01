import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Sproutboat from "@alchemy.run/sproutboat";
import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Effect from "effect/Effect";
import * as path from "pathe";
import { fetchUntil } from "./Http.ts";

// `dev: true` is what `alchemy dev` runs: the Worker must go to Cloudflare's
// local provider, never to Sproutboat Cloud.
const { test } = Test.make({ providers: Sproutboat.providers(), dev: true });

const main = path.resolve(import.meta.dirname, "fixtures/echo.ts");

test.provider(
  "a Worker runs locally in dev mode and is not deployed to Sproutboat Cloud",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();

      const worker = yield* stack.deploy(
        Cloudflare.Worker("EchoLocal", { main, env: { GREETING: "local", CONFIG: { ok: true } } }),
      );
      // The local provider's URL is a localhost one; Sproutboat's is `https://...sproutboat.app`.
      expect(worker.url).toMatch(/^http:\/\/localhost:\d+/);

      const body = yield* fetchUntil(worker.url!, (text) => text.includes('"local"'));
      expect(JSON.parse(body)).toMatchObject({ greeting: "local", config: { ok: true } });

      yield* stack.destroy();
    }),
  { timeout: 120_000, tags: ["local", "provider:sproutboat", "provider:sproutboat:worker"] },
);
