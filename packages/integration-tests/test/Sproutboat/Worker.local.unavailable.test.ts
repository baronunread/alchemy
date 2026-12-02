import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Sproutboat from "@alchemy.run/sproutboat";
import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as path from "pathe";

// A module that does not exist, set before the sidecar starts (it inherits this process's environment): the engine cannot
// load, and local dev must say so and never fall back to workerd or to Sproutboat Cloud.
process.env.SPROUTBOAT_DEV_ENGINE = path.resolve(import.meta.dirname, "fixtures/no-such-engine.ts");

const { test } = Test.make({ providers: Sproutboat.providers(), dev: true });

test.provider(
  "a missing dev engine is a typed error that says how to install it, with no fallback",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();

      const exit = yield* Effect.exit(
        stack.deploy(
          Cloudflare.Worker("NoEngine", {
            main: path.resolve(import.meta.dirname, "fixtures/echo.ts"),
          }),
        ),
      );

      expect(Exit.isFailure(exit)).toBe(true);
      const message = Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "";
      expect(message).toContain("Sproutboat local dev needs the dev engine");
      expect(message).toContain("bun add -d @sproutboat/dev");

      yield* stack.destroy();
    }),
  { timeout: 120_000, tags: ["local", "provider:sproutboat", "provider:sproutboat:worker"] },
);
