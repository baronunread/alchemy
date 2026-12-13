// A Worker written without Effect that consumes a queue and runs on a cron: each leaves a note in KV, under a key the
// request names (a store outlives the app that wrote it, so a fixed key would read the last run's answer).
interface WorkerEnv {
  Cache: KVNamespace;
  Jobs: Queue<{ id: string }>;
}

export default {
  async fetch(request: Request, env: WorkerEnv) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/send/")) {
      await env.Jobs.send({ id: url.pathname.slice("/send/".length) });
      return Response.json({ queued: true });
    }
    if (url.pathname.startsWith("/kv/")) {
      return Response.json({ value: await env.Cache.get(url.pathname.slice("/kv/".length)) });
    }
    return new Response("not found", { status: 404 });
  },

  async queue(batch: MessageBatch<{ id: string }>, env: WorkerEnv) {
    const messages = batch.messages as unknown as Array<Record<string, unknown>>;
    const first = messages[0];
    // What the Cloud hands a queue handler: the Effect consumer is written over this shape.
    await env.Cache.put(
      `queue:${(first?.body as { id: string } | undefined)?.id}`,
      JSON.stringify({
        queue: batch.queue,
        size: messages.length,
        messages: typeof batch.messages,
        isArray: Array.isArray(batch.messages),
        iterable: typeof (batch.messages as unknown as Record<symbol, unknown>)[Symbol.iterator],
        batchKeys: Object.keys(batch),
        messageKeys: first === undefined ? null : Object.keys(first),
        ack: first === undefined ? null : typeof first.ack,
        retry: first === undefined ? null : typeof first.retry,
        id: first?.id ?? null,
      }),
    );
    batch.ackAll();
  },

  async scheduled(controller: ScheduledController, env: WorkerEnv) {
    await env.Cache.put("cron", String(controller.scheduledTime));
  },
};
