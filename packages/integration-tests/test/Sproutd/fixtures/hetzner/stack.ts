import * as Hetzner from "@alchemy.run/hetzner";
import * as Sproutd from "@alchemy.run/sproutd";
import * as Workerd from "@alchemy.run/workerd";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import Api from "./api.ts";
import { Box } from "./box.ts";
import Catalog from "./catalog.ts";

/** A plain Worker beside the Effect ones, on the same Server. */
export const Hello = Workerd.Worker("Hello", {
  main: `${import.meta.dirname}/../pool/hello.mjs`,
  isExternal: true,
  env: { GREETING: process.env.SPROUTD_POOL_GREETING ?? "hello" },
}).pipe(Effect.provide(Box));

export default Alchemy.Stack(
  "SproutdHetzner",
  {
    providers: Layer.mergeAll(Hetzner.providers(), Workerd.providers(), Sproutd.providers()),
    state: Alchemy.localState(),
  },
  Effect.gen(function* () {
    const api = yield* Api;
    const hello = yield* Hello;
    const catalog = yield* Catalog;
    return {
      api: api.url,
      apiName: api.workerName,
      hello: hello.url,
      helloName: hello.workerName,
      catalogName: catalog.workerName,
    };
  }),
);
