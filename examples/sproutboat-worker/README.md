# sproutboat-worker

An Effect Worker with a SQLite-backed Durable Object, deployed to [Sproutboat Cloud](https://sproutboat.com) with `alchemy deploy`.

```sh
export SPROUTBOAT_API_KEY=sbk_...   # a team API key: Settings, API keys, Deploy preset
bun install
bun run deploy
curl https://sproutboat-worker.<team>.sproutboat.app/hit
bun run destroy
```

The only Sproutboat-specific line is `providers: Sproutboat.providers()` in `alchemy.run.ts`. The Worker is the same `Cloudflare.Worker` you would deploy to Cloudflare.
