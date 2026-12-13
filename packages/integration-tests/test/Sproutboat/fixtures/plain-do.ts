import { DurableObject } from "cloudflare:workers";

// A Worker written without Effect that hosts a Durable Object: it is built with the default settings of the provider.
interface WorkerEnv {
  Cache: KVNamespace;
  Counter: DurableObjectNamespace<Counter>;
}

export default {
  async fetch(request: Request, env: WorkerEnv) {
    const { pathname } = new URL(request.url);
    if (pathname === "/counter") {
      const counter = env.Counter.getByName("main");
      return Response.json({ count: await counter.increment() });
    }
    if (pathname.startsWith("/kv/")) {
      const key = pathname.slice("/kv/".length);
      if (request.method === "PUT") {
        await env.Cache.put(key, await request.text());
        return new Response(null, { status: 204 });
      }
      const value = await env.Cache.get(key);
      return value === null ? new Response("not found", { status: 404 }) : new Response(value);
    }
    return new Response("not found", { status: 404 });
  },
};

export class Counter extends DurableObject {
  async increment() {
    const next = ((await this.ctx.storage.get<number>("n")) ?? 0) + 1;
    await this.ctx.storage.put("n", next);
    return next;
  }
}
