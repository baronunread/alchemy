# @alchemy.run/sproutboat

Deploy [Alchemy](https://alchemy.run) Workers to [Sproutboat Cloud](https://sproutboat.com). A `Cloudflare.Worker` keeps its code, bindings and `env`; only the providers line changes.

```sh
npm install alchemy @alchemy.run/sproutboat effect
```

```typescript
// alchemy.run.ts
import * as Sproutboat from "@alchemy.run/sproutboat";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import Api from "./src/Api.ts";

export default Alchemy.Stack(
  "MyApp",
  { providers: Sproutboat.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const api = yield* Api;
    return { url: api.url.as<string>() };
  }),
);
```

Credentials are a team API key (Settings, API keys, **Deploy** preset) in `SPROUTBOAT_API_KEY`, or an Alchemy profile (`alchemy profile edit --add Sproutboat`). See the [docs](https://alchemy.run/sproutboat).

## Local development

`alchemy dev` runs each Worker on Sproutboat's own engine, [`@sproutboat/dev`](https://github.com/sproutboat/cli/tree/main/packages/dev), in the dev sidecar. The provider loads it as a library: no CLI process, no workerd. It needs Bun and a C compiler, and the package (`bun add -d @sproutboat/dev`); without them `alchemy dev` fails with a message that says what to install. Set `SPROUTBOAT_DEV_ENGINE` to a module path to use a checkout of the engine.

- Works: vars, secrets (`.dev.vars` over `env`), KV, D1 with `migrations` (applied to the engine's SQLite file), Queues with a consumer in the same Worker, Durable Objects, cron triggers, hot reload.
- Not supported (refused with a message): service bindings between Workers, static assets, `Alchemy.remote()` resources.
- Local D1 and Queue providers replace Cloudflare's for `alchemy dev`; KV and R2 keep Cloudflare's local providers, which only mint ids. See [`examples/sproutboat-dev`](../../examples/sproutboat-dev).
