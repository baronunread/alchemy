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

Credentials are a team API key (Settings, API keys, **Deploy** preset) in `SPROUTBOAT_API_KEY`, or an Alchemy profile (`alchemy profile edit --add Sproutboat`). `SPROUTBOAT_API_TOKEN` and `SPROUTBOAT_TOKEN` are read too, and `SPROUTBOAT_BASE_URL` (or `SPROUTBOAT_API_URL`) points at another Sproutboat Cloud. `SPROUTBOAT_TEAM` pins the team every operation must find itself in. Sproutboat Cloud refuses bundles built for a compatibility date before `2026-11-18`; an older date is raised with a warning. See the [docs](https://alchemy.run/sproutboat).

## Local development

`alchemy dev` runs each Worker on Sproutboat's own engine, [`@sproutboat/dev`](https://github.com/sproutboat/cli/tree/main/packages/dev), in the dev sidecar. The provider loads it as a library: no CLI process, no workerd. It needs Bun, a C compiler and the package (`bun add -d @sproutboat/dev`). `SPROUTBOAT_DEV_ENGINE` points at a checkout's `packages/dev/src/index.ts` instead of the published package. Without them `alchemy dev` fails with a message that says what is missing.

- Works and tested: vars, secrets (`.dev.vars` over `env`, shared by every Worker of the stack), KV, D1 with `migrations` (applied to the engine's SQLite file), Queues with a consumer in the same Worker, Durable Objects with storage, hot reload. Cron triggers, Durable Object alarms and R2 go through the engine but are not run through this provider yet.
- Not supported (refused with a message): service bindings between Workers, named entrypoints (`entrypoints: [...]`), static assets, `Alchemy.remote()` resources.
- Local D1 and Queue providers replace Cloudflare's for `alchemy dev`; KV and R2 keep Cloudflare's local providers, which only mint ids. See [`examples/sproutboat-dev`](../../examples/sproutboat-dev).

## Live tests

`packages/integration-tests/test/Sproutboat` deploys to a real team, so it runs only when the environment names a **test team** and reads credentials from the environment only:

| Variable | Required | Meaning |
| --- | --- | --- |
| `SPROUTBOAT_API_KEY` | yes | Team API key (Deploy preset). `SPROUTBOAT_API_TOKEN` and `SPROUTBOAT_TOKEN` are accepted too. |
| `SPROUTBOAT_TEAM` | yes | The team slug the key must belong to; the suite fails before creating anything when the key is for another team. |
| `SPROUTBOAT_BASE_URL` | no | API endpoint (default `https://dash.sproutboat.com`); `SPROUTBOAT_API_URL` is accepted too. |
| `SPROUTBOAT_APP_DOMAIN` | no | The domain the Cloud serves apps under (default `sproutboat.app`). |
| `SPROUTBOAT_TEST_RUN` | no | Suffix for app names; set it to a per-run identifier (a CI job id) to run two copies of the suite at once. |

Without the first two the live tests skip. The suite's Worker cases create apps named `alchemy-live-*`, and every app a case creates — including the Durable Object fixture's engine-generated name — is deleted in a `finally` path; a full run is about five builds against the team's rolling 24-hour build quota.
