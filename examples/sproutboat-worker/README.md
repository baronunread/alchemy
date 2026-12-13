# sproutboat-worker

An Effect Worker with a SQLite-backed Durable Object, deployed to [Sproutboat Cloud](https://sproutboat.com) with `alchemy deploy`.

```sh
export SPROUTBOAT_API_KEY=sbk_...   # a team API key: Settings, API keys, Deploy preset
bun install
bun run deploy
curl https://sproutboat-worker.<team>.sproutboat.app/hit
bun run destroy
```

`Sproutboat.Worker` is `Cloudflare.Worker` with another name, and takes the same code: moving the Worker between the two is a rename of `Cloudflare` to `Sproutboat`, and `providers: Sproutboat.providers()` in `alchemy.run.ts` is what deploys it to Sproutboat Cloud. The stack creates nothing on Cloudflare and needs no Cloudflare credentials.
