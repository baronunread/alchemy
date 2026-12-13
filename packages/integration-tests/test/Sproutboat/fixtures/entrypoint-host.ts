import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Sproutboat from "@alchemy.run/sproutboat";
import * as Effect from "effect/Effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

/** A named entrypoint, declared with its implementation. Sproutboat Cloud serves a Worker's default export only. */
export class Admin extends Cloudflare.WorkerEntrypoint<Admin>()(
  "Admin",
  Effect.succeed({ whoami: () => Effect.succeed("Admin") }),
) {}

/**
 * A Worker that lists it under `entrypoints`, the Cloudflare layout. `Sproutboat.Worker` has no such option, so the type
 * rejects it; a stack written without types, or cast, is refused when the Worker is declared.
 */
export class EntrypointHost extends Sproutboat.Worker<EntrypointHost>()("EntrypointHost", {
  entrypoints: [Admin],
} as never) {}

export default EntrypointHost.make(
  { main: import.meta.url },
  Effect.succeed({ fetch: Effect.succeed(HttpServerResponse.text("default")) }),
);
