import * as Sproutboat from "@alchemy.run/sproutboat";
import { buildBundle } from "@alchemy.run/sproutboat/internal/Bundle";
import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import { Artifacts, createArtifactStore, makeScopedArtifacts } from "alchemy/Artifacts";
import * as Effect from "effect/Effect";
import * as path from "pathe";

// The entry the provider generates for an Effect Worker imports its bridge by a bare name, and a bare import of a generated
// entry has to resolve from the project that holds the Worker. A project that deploys to Sproutboat has `@alchemy.run/sproutboat`
// and nothing of Cloudflare's, so the entry must not import `@alchemy.run/cloudflare`. The example below is such a project.
const example = path.resolve(import.meta.dirname, "../../../../examples/sproutboat-worker");

const { test } = Test.make({ providers: Sproutboat.providers() });

test(
  "an Effect Worker bundles in a project that has no Cloudflare package",
  Effect.gen(function* () {
    const bundle = yield* buildBundle({
      id: "Api",
      main: path.join(example, "src/Api.ts"),
      compatibility: { date: "2026-11-18", flags: ["nodejs_compat"] },
      entry: { kind: "effect", exports: {} },
      stack: { name: "bundle-test", stage: "test" },
      extraOptions: undefined,
      rules: undefined,
    }).pipe(Effect.provideService(Artifacts, makeScopedArtifacts(createArtifactStore(), "Api")));
    const main = bundle.files[0]!;
    const code =
      typeof main.content === "string" ? main.content : new TextDecoder().decode(main.content);
    expect(code.length).toBeGreaterThan(0);
    // The bridge is Sproutboat's: it is bundled in, and nothing imports Cloudflare's.
    expect(code).not.toContain("@alchemy.run/cloudflare");
  }),
  { timeout: 120_000, tags: ["local", "provider:sproutboat", "provider:sproutboat:worker"] },
);
