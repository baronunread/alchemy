import * as Effect from "effect/Effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { Backend } from "./backend.ts";

export default Backend.make(
  { main: import.meta.url },
  Effect.succeed({
    greet: (name: string) => Effect.succeed(`hello ${name}`),
    fetch: Effect.succeed(HttpServerResponse.text("backend")),
  }),
);
