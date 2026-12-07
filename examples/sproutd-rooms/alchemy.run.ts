import * as Hetzner from "@alchemy.run/hetzner";
import * as Sproutd from "@alchemy.run/sproutd";
import * as Workerd from "@alchemy.run/workerd";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import Api from "./src/api.ts";

export default Alchemy.Stack(
  "SproutdRooms",
  {
    providers: Layer.mergeAll(Hetzner.providers(), Workerd.providers(), Sproutd.providers()),
    state: Alchemy.localState(),
  },
  Effect.gen(function* () {
    const api = yield* Api;
    return { url: api.url };
  }),
);
