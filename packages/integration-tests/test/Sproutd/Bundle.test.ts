import { bundleWorker, writeBundle } from "@alchemy.run/sproutd/internal/Bundle";
import { expect, layer } from "@alchemy.run/test";
import { DEFAULT_COMPATIBILITY_DATE, type WorkerDescription } from "@alchemy.run/workerd";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

/** The `Api` Worker of the rooms example, as a pool hands it over: one Durable Object class. */
const roomsApi = (main: string): WorkerDescription => ({
  id: "Api",
  name: "api",
  port: 20080,
  route: {},
  main,
  external: false,
  deployment: false,
  compatibility: { date: DEFAULT_COMPATIBILITY_DATE, flags: ["nodejs_compat"] },
  bindings: [],
  secrets: {},
  durableObjects: [{ className: "Room", sqlite: true }],
  sqlMigrations: {},
  crons: [],
  tails: [],
  streamingTails: [],
  outbound: undefined,
  queueConsumers: [],
  workflows: [],
  assets: undefined,
  build: undefined,
});

layer(NodeServices.layer)("sproutd pool bundle", (it) => {
  // The input of the compile kit: the rooms example's Effect Worker, behind
  // the generated entry, bundled by Alchemy's Workers bundler and written to
  // a directory. The example's own pool (`SproutdHetzner.Server`) is part of
  // the bundle, as it is for a real deploy.
  it.effect(
    "bundles the rooms example into a directory",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const main = path.resolve(
          import.meta.dirname,
          "../../../../examples/sproutd-rooms/src/api.ts",
        );
        const dir = yield* fs.makeTempDirectory({ prefix: "sproutd-bundle-" });
        try {
          const bundle = yield* bundleWorker(roomsApi(main), { name: "Rooms", stage: "test" });
          expect(bundle).toBeDefined();
          const written = yield* writeBundle(bundle!, dir);
          expect(written.length).toBeGreaterThan(0);
          expect(bundle!.hash).toMatch(/^[0-9a-f]{64}$/);
          // The entry exports the Durable Object class the generated entry names.
          const entry = yield* fs.readFileString(path.join(dir, written[0]!));
          expect(entry).toContain("Room");
          expect(entry).toContain("cloudflare:workers");
        } finally {
          yield* fs.remove(dir, { recursive: true, force: true });
        }
      }),
    { tags: ["unit", "local"], timeout: 120_000 },
  );

  it.effect(
    "a Worker with no main has no bundle",
    () =>
      Effect.gen(function* () {
        const bundle = yield* bundleWorker(
          { ...roomsApi("unused"), main: undefined },
          { name: "Rooms", stage: "test" },
        );
        expect(bundle).toBeUndefined();
      }),
    { tags: ["unit", "local"], timeout: 30_000 },
  );
});
