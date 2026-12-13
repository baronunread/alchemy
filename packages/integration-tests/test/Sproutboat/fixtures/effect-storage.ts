import * as Sproutboat from "@alchemy.run/sproutboat";
import * as Effect from "effect/Effect";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as path from "pathe";

interface Job {
  id: string;
  text: string;
}

export const Cache = Sproutboat.KV.Namespace("EffectCache");
export const Uploads = Sproutboat.R2.Bucket("EffectUploads");
export const Db = Sproutboat.D1.Database("EffectDb", {
  migrations: path.resolve(import.meta.dirname, "local-migrations"),
});
export const Jobs = Sproutboat.Queues.Queue("EffectJobs");

/** An Effect Worker that reaches KV, R2, D1 and a queue through the capability layers `Sproutboat.*` exports. */
export default class EffectStorage extends Sproutboat.Worker<EffectStorage>()(
  "EffectStorage",
  { main: import.meta.url },
  Effect.gen(function* () {
    const cache = yield* Sproutboat.KV.ReadWriteNamespace(Cache);
    const uploads = yield* Sproutboat.R2.ReadWriteBucket(Uploads);
    const db = yield* Sproutboat.D1.QueryDatabase(Db);
    const jobs = yield* Sproutboat.Queues.WriteQueue(yield* Jobs);

    // Each job a batch delivers is recorded in D1, where the suite reads it back.
    yield* Sproutboat.Queues.consumeQueueMessages<Job>(
      yield* Jobs,
      { batchSize: 5, maxWaitTime: "1 second" },
      (messages) =>
        messages.pipe(
          Stream.runForEach((message) =>
            db
              .prepare("INSERT OR REPLACE INTO processed (id, text) VALUES (?, ?)")
              .bind(message.body.id, message.body.text)
              .run(),
          ),
        ),
    );

    return {
      fetch: Effect.gen(function* () {
        const request = yield* HttpServerRequest;
        const url = new URL(request.url, "https://worker");
        const [, route, name = "default"] = url.pathname.split("/");
        switch (route) {
          case "kv-put":
            yield* cache.put(name, url.searchParams.get("value") ?? "");
            return yield* HttpServerResponse.json({ ok: true });
          case "kv-get":
            return yield* HttpServerResponse.json({ value: yield* cache.get(name) });
          case "r2-put":
            yield* uploads.put(name, url.searchParams.get("value") ?? "");
            return yield* HttpServerResponse.json({ ok: true });
          case "r2-get": {
            const object = yield* uploads.get(name);
            return yield* HttpServerResponse.json({
              value: object === null ? null : yield* object.text(),
            });
          }
          case "notes-add":
            yield* db
              .prepare("INSERT INTO notes (text) VALUES (?)")
              .bind(url.searchParams.get("text") ?? "note")
              .run();
            return yield* HttpServerResponse.json({ ok: true });
          case "notes": {
            const { results } = yield* db.prepare("SELECT id, text FROM notes ORDER BY id").all();
            return yield* HttpServerResponse.json(results);
          }
          case "enqueue":
            yield* jobs.send({ id: name, text: url.searchParams.get("text") ?? "job" });
            return yield* HttpServerResponse.json({ queued: name });
          case "processed": {
            const { results } = yield* db
              .prepare("SELECT id, text FROM processed ORDER BY id")
              .all();
            return yield* HttpServerResponse.json(results);
          }
          default:
            return HttpServerResponse.empty({ status: 404 });
        }
      }).pipe(Effect.scoped, Effect.orDie),
    };
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Sproutboat.KV.ReadWriteNamespaceBinding,
        Sproutboat.R2.ReadWriteBucketBinding,
        Sproutboat.D1.QueryDatabaseBinding,
        Sproutboat.Queues.WriteQueueBinding,
        Sproutboat.Queues.EventSourceLive,
      ),
    ),
  ),
) {}
