import * as Cloudflare from "@alchemy.run/cloudflare";
import { Retry as SproutboatRetry } from "@distilled.cloud/sproutboat/Retry";
import { CredentialsStoreLive } from "alchemy/Auth/Credentials";
import { ProfileStoreLive } from "alchemy/Auth/Profile";
import * as DeployRetry from "alchemy/DeployRetry";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import type { HttpClient } from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import { SproutboatAuth } from "./AuthProvider.ts";
import * as Credentials from "./Credentials.ts";
import { WorkerProvider } from "./Worker.ts";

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
  Layer.mergeAll(Cloudflare.providers(), WorkerProvider()).pipe(
    Layer.provideMerge(Layer.succeed(SproutboatRetry, DeployRetry.policy)),
    Layer.provideMerge(Credentials.fromAuthProvider()),
    Layer.provideMerge(SproutboatAuth),
    Layer.provideMerge(ProfileStoreLive),
    Layer.provideMerge(CredentialsStoreLive),
    Layer.provideMerge(FetchHttpClient.layer),
    Layer.orDie,
  );
