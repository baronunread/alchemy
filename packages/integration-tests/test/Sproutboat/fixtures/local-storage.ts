import { DurableObject } from "cloudflare:workers";

// The Worker of examples/sproutboat-dev, with the env typed here instead of from its stack.
interface WorkerEnv {
  GREETING: string;
  SECRET: string;
  Cache: KVNamespace;
  DB: D1Database;
  Jobs: Queue<Job>;
  Counter: DurableObjectNamespace<Counter>;
}

interface Job {
  id: string;
  text: string;
}

export default {
  async fetch(request: Request, env: WorkerEnv) {
    const url = new URL(request.url);
    const { pathname } = url;

    if (pathname === "/") {
      return Response.json({
        greeting: env.GREETING,
        secretLength: env.SECRET.length,
      });
    }

    // KV: PUT /kv/<key> stores the body, GET /kv/<key> reads it back.
    if (pathname.startsWith("/kv/")) {
      const key = pathname.slice("/kv/".length);
      if (request.method === "PUT") {
        await env.Cache.put(key, await request.text());
        return new Response(null, { status: 204 });
      }
      const value = await env.Cache.get(key);
      return value === null ? new Response("not found", { status: 404 }) : new Response(value);
    }

    // D1: POST /notes?text=... inserts, GET /notes lists.
    if (pathname === "/notes") {
      if (request.method === "POST") {
        const text = url.searchParams.get("text") ?? "note";
        const result = await env.DB.prepare("INSERT INTO notes (text) VALUES (?)").bind(text).run();
        return Response.json({ inserted: result.meta.last_row_id }, { status: 201 });
      }
      const { results } = await env.DB.prepare("SELECT id, text FROM notes ORDER BY id").all();
      return Response.json(results);
    }

    // Queue: POST /jobs?text=... produces; the queue() handler below records each job in D1; GET /processed lists them.
    if (pathname === "/jobs" && request.method === "POST") {
      const job: Job = { id: crypto.randomUUID(), text: url.searchParams.get("text") ?? "job" };
      await env.Jobs.send(job);
      return Response.json({ queued: job.id }, { status: 202 });
    }
    if (pathname === "/processed") {
      const { results } = await env.DB.prepare(
        "SELECT id, text FROM processed ORDER BY text",
      ).all();
      return Response.json(results);
    }

    // Durable Object: POST /counter increments, GET /counter reads. The count lives in the object's storage.
    if (pathname === "/counter") {
      const counter = env.Counter.getByName("main");
      return Response.json({
        count: request.method === "POST" ? await counter.increment() : await counter.value(),
      });
    }

    return new Response("not found", { status: 404 });
  },

  async queue(batch: MessageBatch<Job>, env: WorkerEnv) {
    for (const message of batch.messages) {
      await env.DB.prepare("INSERT OR REPLACE INTO processed (id, text) VALUES (?, ?)")
        .bind(message.body.id, message.body.text)
        .run();
      message.ack();
    }
  },
};

export class Counter extends DurableObject {
  async increment() {
    const next = ((await this.ctx.storage.get<number>("n")) ?? 0) + 1;
    await this.ctx.storage.put("n", next);
    return next;
  }

  async value() {
    return (await this.ctx.storage.get<number>("n")) ?? 0;
  }
}
