import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Effect from "effect/Effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

/** A named entrypoint, declared with its implementation. Sproutboat Cloud serves a Worker's default export only. */
export class Admin extends Cloudflare.WorkerEntrypoint<Admin>()(
  "Admin",
  Effect.succeed({ whoami: () => Effect.succeed("Admin") }),
) {}

/** The Worker lists it under `entrypoints`, which is what exports it. */
export class EntrypointHost extends Cloudflare.Worker<EntrypointHost>()("EntrypointHost", {
  entrypoints: [Admin],
}) {}

export default EntrypointHost.make(
  { main: import.meta.url },
  Effect.succeed({ fetch: Effect.succeed(HttpServerResponse.text("default")) }),
);
