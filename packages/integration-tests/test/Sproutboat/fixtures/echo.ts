// Async (non-Effect) Worker that echoes its env back as JSON. The secret is
// reported by length, so the response never carries it. `fetch` is a method,
// which is the form Sproutboat Cloud's handler check looks for.
export default {
  async scheduled() {
    // The live suite declares a cron trigger on this Worker; the Cloud needs the
    // handler to exist.
  },
  async fetch(_request: Request, env: { GREETING: string; TOKEN?: string; CONFIG: unknown }) {
    return new Response(
      JSON.stringify({
        greeting: env.GREETING,
        tokenLength: env.TOKEN?.length ?? null,
        config: env.CONFIG,
      }),
      { headers: { "content-type": "application/json" } },
    );
  },
};
