import { Retry as SproutboatRetry } from "@distilled.cloud/sproutboat/Retry";
import { CredentialsStoreLive } from "alchemy/Auth/Credentials";
import { ProfileStoreLive } from "alchemy/Auth/Profile";
import * as DeployRetry from "alchemy/DeployRetry";
import * as ProviderLayer from "alchemy/Local/ProviderLayer";
import * as Provider from "alchemy/Provider";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import { SproutboatAuth } from "./AuthProvider.ts";
import * as Credentials from "./Credentials.ts";
import { Database, DatabaseProvider } from "./D1/Database.ts";
import { Namespace, NamespaceProvider } from "./KV/Namespace.ts";
import { DatabaseProviderLocal } from "./Local/D1.ts";
import { sproutboatDevServices } from "./Local/Engine.ts";
import { LocalWorkerProvider } from "./Local/Worker.ts";
import { Queue, QueueProvider } from "./Queues/Queue.ts";
import { Bucket, BucketProvider } from "./R2/Bucket.ts";
import { Worker } from "./Worker.ts";
import { LiveWorkerProvider } from "./WorkerProvider.ts";

/** Service tag bundling every Sproutboat provider. */
export class Providers extends Provider.ProviderCollection<Providers>()("Sproutboat") {}

export type ProviderRequirements = Layer.Services<ReturnType<typeof providers>>;

// `alchemy dev` runs on Sproutboat's own engine (`@sproutboat/dev`), never on workerd and never on the Cloud. The local variants
// share one engine per stack build: a module-memoized layer reference.
const localServices = () => sproutboatDevServices();

/**
 * The provider for `Sproutboat.Worker`, registered the way Cloudflare registers its own: a live variant (this package, deploys
 * to Sproutboat Cloud) and a local one (`alchemy dev`, which runs the Worker in Sproutboat's engine, in the dev sidecar). A dev
 * run never builds on, or spends the quota of, Sproutboat Cloud.
 */
const WorkerProvider = () =>
  ProviderLayer.dual(Worker, {
    live: () => LiveWorkerProvider(),
    local: () => LocalWorkerProvider().pipe(Layer.provide(localServices())),
  });

/** A D1 database is a name on the Cloud, and a name plus a migrated file in `alchemy dev`. */
const DatabaseProviders = () =>
  ProviderLayer.dual(Database, {
    live: () => DatabaseProvider(),
    local: () => DatabaseProviderLocal().pipe(Layer.provide(localServices())),
  });

/**
 * Deploy `Sproutboat.Worker` to [Sproutboat Cloud](https://sproutboat.com).
 *
 * The layer registers the providers of every Sproutboat resource (`Worker`,
 * `KV.Namespace`, `D1.Database`, `R2.Bucket`, `Queues.Queue`) and the
 * credentials they use. It has no Cloudflare in it: a stack of Sproutboat
 * resources creates nothing on Cloudflare and needs no Cloudflare
 * credentials, and `Cloudflare.providers()` can be merged beside it in a
 * stack that also deploys to Cloudflare.
 *
 * A Worker declared in a stack is built exactly as it is for Cloudflare and
 * uploaded to Sproutboat Cloud as a `kind: "bundle"` build; credentials are a
 * Sproutboat team API key, read from `SPROUTBOAT_API_KEY` or an Alchemy
 * profile.
 *
 * Sproutboat Cloud refuses a bundle built for a compatibility date before
 * `2026-11-18`. An older date is raised to it, and the deploy warns with the
 * date the Worker asked for; set `compatibility.date` to `2026-11-18` or later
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
 * ### Next to Cloudflare
 * **Example:** One stack that deploys to both
 * ```typescript
 * providers: Layer.mergeAll(Cloudflare.providers(), Sproutboat.providers()),
 * ```
 *
 * @layer
 * @provides Sproutboat.Worker
 * @product Sproutboat
 */
export const providers = () =>
  Layer.effect(Providers, Provider.collection([Bucket, Database, Namespace, Queue, Worker])).pipe(
    Layer.provide(
      Layer.mergeAll(
        BucketProvider(),
        DatabaseProviders(),
        NamespaceProvider(),
        QueueProvider(),
        WorkerProvider(),
      ),
    ),
    Layer.provideMerge(Layer.succeed(SproutboatRetry, DeployRetry.policy)),
    Layer.provideMerge(Credentials.fromAuthProvider()),
    Layer.provideMerge(SproutboatAuth),
    Layer.provideMerge(ProfileStoreLive),
    Layer.provideMerge(CredentialsStoreLive),
    Layer.provideMerge(FetchHttpClient.layer),
    Layer.orDie,
  );
