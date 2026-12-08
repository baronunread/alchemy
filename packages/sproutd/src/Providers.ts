import * as Provider from "alchemy/Provider";
import * as Layer from "effect/Layer";
import { Apps, AppsProvider } from "./Apps.ts";
import { Build, BuildProvider } from "./Build.ts";
import { Install, InstallProvider } from "./Install.ts";

/** Service tag bundling every sproutd provider. */
export class Providers extends Provider.ProviderCollection<Providers>()("Sproutd") {}

/** The services the sproutd providers Layer requires. */
export type ProviderRequirements = Layer.Services<ReturnType<typeof providers>>;

/**
 * The sproutd providers Layer. sproutd has no account and no API: a pool runs
 * on the box its pool Layer names, so add that cloud's providers beside these
 * (`Hetzner.providers()` for `SproutdHetzner.Server`), and the workerd
 * providers, which hold the Worker resource.
 *
 * @example
 * ```ts
 * Alchemy.Stack(
 *   "App",
 *   {
 *     providers: Layer.mergeAll(Hetzner.providers(), Workerd.providers(), Sproutd.providers()),
 *   },
 *   ...
 * )
 * ```
 */
export const providers = () =>
  Layer.effect(Providers, Provider.collection([Build, Install, Apps])).pipe(
    Layer.provide(Layer.mergeAll(BuildProvider(), InstallProvider(), AppsProvider())),
    Layer.orDie,
  );
