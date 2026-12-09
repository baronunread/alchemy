import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Sproutboat from "@alchemy.run/sproutboat";
import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as path from "pathe";

// `@sproutboat/dev` resolves here, so the default specifier would load. This file's sidecar is its own (a distinct
// omitEnv key, so it is not the one the local tests already started) and is pointed at a module that does not exist.
// The engine cannot load, and local dev must say so and never fall back to workerd or to Sproutboat Cloud.
const missingEngine = "@sproutboat/dev-not-installed";

const { test } = Test.make({
  providers: Sproutboat.providers(),
  dev: true,
  // Distinct from the local tests' sidecar. The prefix matches no real variable, so the missing specifier set below
  // is still inherited when this sidecar starts.
  sidecar: { omitEnv: ["SPROUTBOAT_UNAVAILABLE_SIDECAR"] },
});

test.provider(
  "a missing dev engine is a typed error that says how to install it, with no fallback",
  (stack) =>
    Effect.gen(function* () {
      // The sidecar copies the environment when it starts, on the first provider call below. `exclusive` keeps another
      // file from spawning its own sidecar while this variable points at a missing module.
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          const saved = process.env.SPROUTBOAT_DEV_ENGINE;
          process.env.SPROUTBOAT_DEV_ENGINE = missingEngine;
          return saved;
        }),
        (saved) =>
          Effect.sync(() => {
            if (saved === undefined) delete process.env.SPROUTBOAT_DEV_ENGINE;
            else process.env.SPROUTBOAT_DEV_ENGINE = saved;
          }),
      );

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
      expect(message).toContain(missingEngine);

      yield* stack.destroy();
    }),
  {
    timeout: 120_000,
    exclusive: true,
    tags: ["local", "provider:sproutboat", "provider:sproutboat:worker"],
  },
);
