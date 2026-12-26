# @alchemy.run/sproutboat

Deploy [Alchemy](https://alchemy.run) Workers to [Sproutboat Cloud](https://sproutboat.com). `Sproutboat.Worker` is `Cloudflare.Worker` with another name and takes the same code, bindings and `env`. A stack of Sproutboat resources creates nothing on Cloudflare and needs no Cloudflare credentials.

```sh
npm install alchemy @alchemy.run/sproutboat effect
```

```typescript
// alchemy.run.ts
import * as Sproutboat from "@alchemy.run/sproutboat";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import Api from "./src/Api.ts"; // export default class Api extends Sproutboat.Worker<Api>()(...)

export default Alchemy.Stack(
  "MyApp",
  { providers: Sproutboat.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const api = yield* Api;
    return { url: api.url.as<string>() };
  }),
);
```

## From Cloudflare

Moving a Worker is a rename of `Cloudflare` to `Sproutboat`: `Sproutboat.Worker`, `Sproutboat.KV`, `Sproutboat.D1`, `Sproutboat.R2`, `Sproutboat.Queues`, `Sproutboat.DurableObject`, `Sproutboat.cron`, `Sproutboat.bindWorker` and `Sproutboat.Fetch` have the shapes of their Cloudflare namesakes, including the `objects` layout of a Worker that hosts Durable Objects. Both sets of providers can sit in one stack (`Layer.mergeAll(Cloudflare.providers(), Sproutboat.providers())`), and their resources never share state.

What is not a rename:

- Sproutboat stores each app's KV namespace, D1 database, R2 bucket and queues per app, under the binding's name; sharing a store between apps is not supported yet. The resources create nothing themselves; bind one from one Worker.
- `alchemy destroy` deletes the app, not its KV, D1, R2, queue or Durable Object data, and there is no API to delete that data yet; the provider warns on destroy. The data is keyed by team, app name and binding name. A Worker with a fixed `name` reads it again when deployed again, and the provider prints the Cloud's `reused-name-storage` warning; a Worker with a generated name starts empty, and the old data is not used again. Each deleted app that had a storage binding counts a fixed 10 MiB against the team's storage limit, with no expiry. Changing a Worker's `name`, or renaming a store (its logical id in an Effect Worker, its `env` key in a Worker written without Effect), starts empty and prints nothing. `RemovalPolicy.retain()` on a store you want to keep leaves it out of a destroy; `RemovalPolicy.protect()` on a named production Worker makes a plan that would replace or delete it fail.
- A Worker consumes the queue it binds: `Sproutboat.Queues.consumeQueueMessages` in an Effect Worker, `consumes: { JOBS: { batchSize: 5 } }` in a Worker written without Effect. There is no `Consumer` resource.
- D1 `migrations` are applied by `alchemy dev`. Sproutboat Cloud has no migration step yet, so a deploy of a Worker that binds a database with `migrations` is refused with a message.
- What the provider does not deploy is not a prop: static assets, routes, custom domains, tail consumers, `limits`, `placement`, `observability`, `logpush`, `cache`, `prewarm`, `workersDev`, `access`, `tags`, named entrypoints (`entrypoints`, a service binding with an `entrypoint` or `props`) and the Cloudflare-only bindings. Passing one anyway, untyped or cast, is refused with a message that names it.
- Wrangler's `secrets.required` (`required_secrets` on the Cloud) is not a prop yet. A deploy sends the live app's current list back unchanged when the API key can read it (`secret:list`), so a list set with the CLI or dashboard survives, except a secret the stack removes from `env`, which leaves the list with it; a new app starts empty, and a key that cannot list secrets clears the list (a warning says so).
- Sproutboat Cloud identifies an app by its team and name: an app deleted and created again under the same name is the same app, and a stack whose state records it deploys over it and destroys it. An app not in the stack's state is taken over only with `--adopt`; with a key of another team than the one the stack deployed with, a deploy over an app of the same name there, and a destroy, are refused with `SproutboatWrongTeam`.
- A `Cloudflare.Worker` in an existing stack's state is another resource type: with only `Sproutboat.providers()` in the layer, the plan stops with a `MissingProviderError` for the old row, and a resource that leaves the program is destroyed. `Worker.URL` is not provided yet.

## Credentials

Credentials are a team API key (Settings, API keys, **Deploy** preset) in `SPROUTBOAT_API_KEY`, or an Alchemy profile (`alchemy profile edit --add Sproutboat`). `SPROUTBOAT_API_TOKEN` and `SPROUTBOAT_TOKEN` are read too, and `SPROUTBOAT_BASE_URL` (or `SPROUTBOAT_API_URL`) points at another Sproutboat Cloud. `SPROUTBOAT_TEAM` pins the team every operation must find itself in. Sproutboat Cloud refuses bundles built for a compatibility date before `2026-11-18`; an older date is raised with a warning. See the [docs](https://alchemy.run/sproutboat).

## Local development

`alchemy dev` runs each Worker on Sproutboat's own engine, [`@sproutboat/dev`](https://github.com/sproutboat/cli/tree/main/packages/dev), in the dev sidecar. The provider loads it as a library: no CLI process, no workerd. It needs Bun, a C compiler and the package (`bun add -d @sproutboat/dev`). `SPROUTBOAT_DEV_ENGINE` points at a checkout's `packages/dev/src/index.ts` instead of the published package. Without them `alchemy dev` fails with a message that says what is missing.

- Works and tested: vars, secrets (`.dev.vars` over `env`, shared by every Worker of the stack), KV, D1 with `migrations` (applied to the engine's SQLite file), R2, Queues with a consumer in the same Worker, Durable Objects with storage (also under `objects`), hot reload. Cron triggers and Durable Object alarms go through the engine but are not run through this provider yet.
- Not supported (refused with a message): service bindings between Workers and named entrypoints.
- The local D1 provider applies a database's `migrations` to the engine's own SQLite file; KV, R2 and queues are the engine's own per Worker and binding name. See [`examples/sproutboat-dev`](../../examples/sproutboat-dev).

## Live tests

`packages/integration-tests/test/Sproutboat` deploys to a real team, so it runs only when the environment names a **test team** and reads credentials from the environment only:

| Variable | Required | Meaning |
| --- | --- | --- |
| `SPROUTBOAT_API_KEY` | yes | Team API key (Deploy preset). `SPROUTBOAT_API_TOKEN` and `SPROUTBOAT_TOKEN` are accepted too. |
| `SPROUTBOAT_TEAM` | yes | The team slug the key must belong to; the suite fails before creating anything when the key is for another team. |
| `SPROUTBOAT_BASE_URL` | no | API endpoint (default `https://dash.sproutboat.com`); `SPROUTBOAT_API_URL` is accepted too. |
| `SPROUTBOAT_APP_DOMAIN` | no | The domain the Cloud serves apps under (default `sproutboat.app`). |
| `SPROUTBOAT_TEST_RUN` | no | Suffix for app names; set it to a per-run identifier (a CI job id) to run two copies of the suite at once. |

Without the first two the live tests skip. The suite's Worker cases create apps named `alchemy-live-*`, and every app a case creates — including the Durable Object fixture's engine-generated name — is deleted in a `finally` path; a full run is about 13 builds against the team's rolling 24-hour build quota. Run it one case at a time to stay inside the team's concurrency limit: `pnpm test:integration test/Sproutboat --concurrency 1 --sequential --retry 0`.
