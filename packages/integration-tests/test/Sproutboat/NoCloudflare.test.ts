import * as Sproutboat from "@alchemy.run/sproutboat";
import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Effect from "effect/Effect";
import { resourceTypesOf } from "./Types.ts";

// A deploy, not `alchemy dev`: the providers that run are the live ones. The storage resources of Sproutboat are names, so their
// live providers read no credential and make no call, so the stack deploys in any shell, whatever it exports. Before the types were
// Sproutboat's own, declaring a KV namespace, a database, a bucket or a queue created a real Cloudflare resource here.
const { test } = Test.make({ providers: Sproutboat.providers() });

test.provider(
  "KV, D1, R2 and Queue resources deploy with no credentials and create nothing on Cloudflare",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();

      const deployed = yield* stack.deploy(
        Effect.gen(function* () {
          return {
            cache: yield* Sproutboat.KV.Namespace("Cache"),
            db: yield* Sproutboat.D1.Database("Db"),
            uploads: yield* Sproutboat.R2.Bucket("Uploads"),
            jobs: yield* Sproutboat.Queues.Queue("Jobs"),
          };
        }),
      );

      // Names, and nothing an account hands out: no id, no account.
      for (const name of [
        deployed.cache.namespaceName,
        deployed.db.databaseName,
        deployed.uploads.bucketName,
        deployed.jobs.queueName,
      ]) {
        expect(name).toMatch(/^[a-z0-9][a-z0-9-]*$/);
      }
      expect(Object.keys(deployed.cache).sort()).toEqual(["namespaceName"]);

      const types = yield* resourceTypesOf(stack);
      expect([...types].sort()).toEqual([
        "Sproutboat.D1.Database",
        "Sproutboat.KV.Namespace",
        "Sproutboat.Queues.Queue",
        "Sproutboat.R2.Bucket",
      ]);

      yield* stack.destroy();
    }),
  { timeout: 60_000, tags: ["local", "provider:sproutboat"] },
);
