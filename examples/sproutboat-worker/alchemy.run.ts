import * as Sproutboat from "@alchemy.run/sproutboat";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import Api from "./src/Api.ts";

export default Alchemy.Stack(
  "SproutboatWorkerExample",
  {
    // `Cloudflare.Worker` deploys to Sproutboat Cloud with this layer.
    providers: Sproutboat.providers(),
    state: Alchemy.localState(),
  },
  Effect.gen(function* () {
    const api = yield* Api;
    return { url: api.url.as<string>() };
  }),
);
