import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import Counter from "./Counter.ts";

export default class Api extends Cloudflare.Worker<Api>()(
  "Api",
  {
    main: import.meta.url,
    // The app's name, and so its URL: https://sproutboat-worker.<team>.sproutboat.app
    name: "sproutboat-worker",
    // Plain values become vars; a `Redacted` value becomes a secret.
    env: { GREETING: "hello from Alchemy" },
  },
  Effect.gen(function* () {
    const counters = yield* Counter;
    return {
      fetch: Effect.gen(function* () {
        // Read per request: the vars exist only inside the deployed Worker.
        const greeting = yield* Config.String("GREETING");
        const request = yield* HttpServerRequest;
        const { pathname } = new URL(request.url, "https://worker");
        if (pathname === "/") return HttpServerResponse.text(greeting);
        if (pathname === "/hit") {
          const n = yield* counters.getByName("main").hit();
          return yield* HttpServerResponse.json({ n });
        }
        return HttpServerResponse.empty({ status: 404 });
      }).pipe(Effect.scoped, Effect.orDie),
    };
  }),
) {}
