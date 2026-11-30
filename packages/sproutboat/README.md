# @alchemy.run/sproutboat

Deploy [Alchemy](https://alchemy.run) Workers to [Sproutboat Cloud](https://sproutboat.com). A `Cloudflare.Worker` keeps its code, bindings and `env`; only the providers line changes.

```sh
npm install alchemy @alchemy.run/sproutboat effect
```

```typescript
// alchemy.run.ts
import * as Sproutboat from "@alchemy.run/sproutboat";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import Api from "./src/Api.ts";

export default Alchemy.Stack(
  "MyApp",
  { providers: Sproutboat.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const api = yield* Api;
    return { url: api.url.as<string>() };
  }),
);
```

Credentials are a team API key (Settings, API keys, **Deploy** preset) in `SPROUTBOAT_API_KEY`, or an Alchemy profile (`alchemy profile edit --add Sproutboat`). See the [docs](https://alchemy.run/sproutboat).
