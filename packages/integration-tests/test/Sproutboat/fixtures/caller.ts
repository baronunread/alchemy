import * as Sproutboat from "@alchemy.run/sproutboat";
import * as Effect from "effect/Effect";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { Backend } from "./backend.ts";

/** A Worker that calls another one through a service binding, by method (`bindWorker`) and by request (`Fetch`). */
export default class Caller extends Sproutboat.Worker<Caller>()(
  "Caller",
  { main: import.meta.url },
  Effect.gen(function* () {
    const backend = yield* Sproutboat.bindWorker(Backend);
    const fetchBackend = yield* Sproutboat.Fetch(yield* Backend);
    return {
      fetch: Effect.gen(function* () {
        const request = yield* HttpServerRequest;
        const url = new URL(request.url, "https://worker");
        const [, route, name = "world"] = url.pathname.split("/");
        if (route === "greet") {
          return yield* HttpServerResponse.json({ value: yield* backend.greet(name) });
        }
        if (route === "fetch") {
          const response = yield* fetchBackend(HttpClientRequest.get("http://backend/"));
          return yield* HttpServerResponse.json({ value: yield* response.text });
        }
        return HttpServerResponse.empty({ status: 404 });
      }).pipe(Effect.scoped, Effect.orDie),
    };
  }).pipe(Effect.provide(Sproutboat.FetchBinding)),
) {}
