import * as Cloudflare from "@alchemy.run/cloudflare";
import { Database, ProviderLive as D1ProviderLive } from "@alchemy.run/cloudflare/D1/Database";
import { Consumer, ConsumerProviderLive } from "@alchemy.run/cloudflare/Queues/Consumer";
import { Queue, ProviderLive as QueueProviderLive } from "@alchemy.run/cloudflare/Queues/Queue";
import { Worker } from "@alchemy.run/cloudflare/Workers/Worker";
import { Retry as SproutboatRetry } from "@distilled.cloud/sproutboat/Retry";
import { CredentialsStoreLive } from "alchemy/Auth/Credentials";
import { ProfileStoreLive } from "alchemy/Auth/Profile";
import * as DeployRetry from "alchemy/DeployRetry";
import * as ProviderLayer from "alchemy/Local/ProviderLayer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import type { HttpClient } from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import { SproutboatAuth } from "./AuthProvider.ts";
import * as Credentials from "./Credentials.ts";
import { DatabaseProviderLocal } from "./Local/D1.ts";
import { sproutboatDevServices } from "./Local/Engine.ts";
import { ConsumerProviderLocal, QueueProviderLocal } from "./Local/Queues.ts";
import { sproutboatLocalState } from "./Local/State.ts";
import { LocalWorkerProvider } from "./Local/Worker.ts";
import { LiveWorkerProvider } from "./Worker.ts";

// `alchemy dev` runs on Sproutboat's own engine (`@sproutboat/dev`), never on workerd and never on the Cloud. The local variants
// share one engine and one registry per stack build: module-memoized layer references, as Cloudflare's local runtime is.
const localServices = () => Layer.mergeAll(sproutboatDevServices(), sproutboatLocalState());

/**
 * The provider for `Cloudflare.Worker`, registered the way Cloudflare registers its own: a live variant (this package, deploys
 * to Sproutboat Cloud) and a local one (`alchemy dev`, which runs the Worker in Sproutboat's engine, in the dev sidecar). A dev
 * run never builds on, or spends the quota of, Sproutboat Cloud.
 */
const WorkerProvider = () =>
  ProviderLayer.dual(Worker, {
    live: () => LiveWorkerProvider(),
    local: () => LocalWorkerProvider().pipe(Layer.provide(localServices())),
  });

/**
 * Cloudflare's own live providers for D1, Queues and Consumers, with local variants that need no workerd: a database is a file
 * of the engine and a queue is an entry the Worker provider wires into the engine. KV and R2 keep Cloudflare's local
 * providers, which only mint `dev:` ids.
 */
const StorageProviders = () =>
  Layer.mergeAll(
    ProviderLayer.dual(Database, {
      live: () => D1ProviderLive(),
      local: () => DatabaseProviderLocal().pipe(Layer.provide(localServices())),
    }),
    ProviderLayer.dual(Queue, {
      live: () => QueueProviderLive(),
      local: () => QueueProviderLocal().pipe(Layer.provide(localServices())),
    }),
    ProviderLayer.dual(Consumer, {
      live: () => ConsumerProviderLive(),
      local: () => ConsumerProviderLocal().pipe(Layer.provide(localServices())),
    }),
  );

type CloudflareProviders = ReturnType<typeof Cloudflare.providers>;

export type ProviderRequirements = Layer.Services<ReturnType<typeof providers>>;

/**
 * Deploy `Cloudflare.Worker` to [Sproutboat Cloud](https://sproutboat.com)
 * instead of Cloudflare.
 *
 * The layer registers the Sproutboat provider for the `Cloudflare.Worker`
 * resource type, next to `Cloudflare.providers()` (which supplies the
 * providers of every other Cloudflare resource and the bindings). A Worker
 * declared in a stack is built exactly as it is for Cloudflare and uploaded to
 * Sproutboat Cloud as a `kind: "bundle"` build; credentials are a Sproutboat
 * team API key, read from `SPROUTBOAT_API_KEY` or an Alchemy profile.
 *
 * Sproutboat Cloud refuses a bundle built for a compatibility date before
 * `2026-11-18`. An older date is raised to it, and the deploy warns with the
 * date the Worker asked for; set `compatibilityDate` to `2026-11-18` or later
 * to silence the warning. `SPROUTBOAT_TEAM` pins the team every operation must
 * find itself in, and `SPROUTBOAT_APP_DOMAIN` names the domain apps are served
 * under when the Cloud does not report it.
 *
 * ### Deploying a Worker to Sproutboat Cloud
 * **Example:** An Effect Worker with a Durable Object
 * ```typescript
 * // alchemy.run.ts
 * import * as Alchemy from "alchemy";
 * import * as Sproutboat from "@alchemy.run/sproutboat";
 * import * as Effect from "effect/Effect";
 * import Api from "./src/Api.ts";
 *
 * export default Alchemy.Stack(
 *   "MyApp",
 *   {
 *     providers: Sproutboat.providers(),
 *     state: Alchemy.localState(),
 *   },
 *   Effect.gen(function* () {
 *     const api = yield* Api;
 *     return { url: api.url };
 *   }),
 * );
 * ```
 *
 * @layer
 * @provides Cloudflare.Worker
 * @product Sproutboat
 */
export const providers = (): Layer.Layer<
  Layer.Success<CloudflareProviders> | Credentials.Credentials | HttpClient,
  never,
  Layer.Services<CloudflareProviders>
> =>
  Layer.mergeAll(WorkerProvider(), StorageProviders()).pipe(
    // The local variants run on Sproutboat's engine; the rest of `Cloudflare.providers()` (KV, R2, the bindings) is Cloudflare's.
    Layer.provideMerge(Cloudflare.providers()),
    Layer.provideMerge(Layer.succeed(SproutboatRetry, DeployRetry.policy)),
    Layer.provideMerge(Credentials.fromAuthProvider()),
    Layer.provideMerge(SproutboatAuth),
    Layer.provideMerge(ProfileStoreLive),
    Layer.provideMerge(CredentialsStoreLive),
    Layer.provideMerge(FetchHttpClient.layer),
    Layer.orDie,
  );
