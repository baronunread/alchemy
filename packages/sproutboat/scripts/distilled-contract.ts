#!/usr/bin/env -S bun
/**
 * distilled-contract — run the Sproutboat SDK contracts against a generated
 * SDK entry, with stock Distilled and no patches:
 *
 *   - R2 object keys: the key is a standard query parameter on the
 *     documented route, URL-encoded as one value (slashes, spaces, "+", "%",
 *     "?", "#", "&", "=" and non-ASCII round-trip);
 *   - build events stream: `streamBuildEvents` streams `text/event-stream`
 *     messages as `{ event, data, id? }`, skips `: keepalive` comments and
 *     stops after `done`/`error`;
 *   - typed refusals: the spec's `reason` schemas become their own classes,
 *     including quotas and 429s, with the status class as fallback.
 *
 * Usage:
 *   bun scripts/distilled-contract.ts --sdk <path/to/sproutboat/src/index.ts>
 *
 * `scripts/check-zero-patches.ts` points this at the SDK it generates from
 * stock Distilled in a scratch directory.
 */

import { createRequire } from "node:module";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

export interface ContractResult {
  readonly name: string;
  readonly ok: boolean;
  readonly detail?: string;
}

const args = process.argv.slice(2);
const valueOf = (flag: string): string | undefined => {
  const at = args.indexOf(flag);
  return at === -1 ? undefined : args[at + 1];
};

const repoRoot = path.resolve(import.meta.dirname, "../../..");
const sdkPath = path.resolve(
  valueOf("--sdk") ??
    process.env.SPROUTBOAT_SDK_ENTRY ??
    path.join(repoRoot, "submodules/distilled/packages/sproutboat/src/index.ts"),
);

const Sproutboat: any = await import(pathToFileURL(sdkPath).href);

// Resolve `effect` from the SDK package's own node_modules so the layers and
// values this script creates belong to the same Effect module instance the SDK
// imports (a stock Distilled tree can have its own workspace node_modules).
const sdkRequire = createRequire(path.join(path.dirname(sdkPath), "..", "package.json"));
const effectEntry = sdkRequire.resolve("effect");
const { Effect, Layer, Redacted, Stream } = await import(pathToFileURL(effectEntry).href);
const FetchHttpClient = await import(
  pathToFileURL(sdkRequire.resolve("effect/http/FetchHttpClient")).href
);

const sha = "a".repeat(64);
const clientLayer = (baseUrl: string) =>
  Layer.merge(
    FetchHttpClient.layer,
    Sproutboat.fromApiKey({ apiKey: Redacted.make("sbk_test"), baseUrl }),
  );

const withRetryOff = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Sproutboat.Retry.none as any) as Effect.Effect<A, E, Exclude<R, any>>;

const failureTag = (error: any): string =>
  typeof error?._tag === "string" ? error._tag : String(error);

const expectEqual = (actual: unknown, expected: unknown): string | undefined =>
  JSON.stringify(actual) === JSON.stringify(expected)
    ? undefined
    : `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`;

const results: ContractResult[] = [];
const check = async (
  name: string,
  body: () => Promise<string | undefined> | string | undefined,
) => {
  try {
    const detail = await body();
    results.push(detail === undefined ? { name, ok: true } : { name, ok: false, detail });
  } catch (error) {
    results.push({
      name,
      ok: false,
      detail: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
    });
  }
};

// ---------------------------------------------------------------------------
// R2 keys: PUT/GET/DELETE /v1/apps/{project}/r2/{bucket}/objects?key=...

const r2Seen: Array<{
  method: string;
  url: string;
  pathname: string;
  search: string;
  contentType: string | null;
  bytes: number[];
}> = [];

const r2Server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(request) {
    const url = new URL(request.url);
    const body = new Uint8Array(await request.arrayBuffer());
    r2Seen.push({
      method: request.method,
      url: request.url,
      pathname: url.pathname,
      search: url.search,
      contentType: request.headers.get("content-type"),
      bytes: [...body],
    });
    const key = url.searchParams.get("key");
    if (request.method === "GET") {
      return new Response(new Uint8Array([1, 2, 3]), {
        headers: { "content-type": "image/png" },
      });
    }
    if (request.method === "DELETE") {
      return Response.json({ key, deleted: true });
    }
    return Response.json({ key, size: body.length, etag: "etag-1" });
  },
});

const r2Layer = clientLayer(`http://127.0.0.1:${r2Server.port}`);

const r2Call = async (name: string, effect: Effect.Effect<any, any, any>) => {
  const result: any = await Effect.runPromise(
    withRetryOff(effect).pipe(
      Effect.map((value) => ({ ok: true as const, value })),
      Effect.catch((error: any) => Effect.succeed({ ok: false as const, error })),
      Effect.provide(r2Layer),
    ) as any,
  );
  if (!result.ok)
    throw new Error(`${name} failed: ${failureTag(result.error)} ${result.error?.message ?? ""}`);
  return result.value;
};

const R2_KEYS = ["assets/a b/logo.png", "dir/a+b?x=1&y=2#frag", "100% done/子/😀.txt", "plain.txt"];

for (const key of R2_KEYS) {
  await check(
    `R2 key ${JSON.stringify(key)} round-trips as an encoded query parameter`,
    async () => {
      r2Seen.length = 0;
      const putResult = await r2Call(
        "putR2Object",
        Sproutboat.putR2Object({
          project: "p",
          bucket: "FILES",
          key,
          body: new Uint8Array([104, 105]),
        }),
      );
      const put = r2Seen[r2Seen.length - 1]!;
      if (put.method !== "PUT" || put.pathname !== "/v1/apps/p/r2/FILES/objects") {
        return `PUT went to ${put.method} ${put.pathname}`;
      }
      const parsed = new URL(put.url);
      if (parsed.searchParams.get("key") !== key) {
        return `PUT key decoded to ${JSON.stringify(parsed.searchParams.get("key"))}`;
      }
      if (key.includes("/") && !put.search.includes("%2F")) {
        return `PUT query did not percent-encode "/": ${put.search}`;
      }
      if (put.pathname.includes("/objects/")) return `PUT used the legacy path: ${put.pathname}`;
      if (!put.contentType?.includes("application/octet-stream")) {
        return `PUT content-type was ${put.contentType}`;
      }
      if (putResult?.key !== key) return `PUT response key was ${JSON.stringify(putResult?.key)}`;

      const got = await r2Call(
        "getR2Object",
        Sproutboat.getR2Object({ project: "p", bucket: "FILES", key }),
      );
      const get = r2Seen[r2Seen.length - 1]!;
      if (get.method !== "GET" || get.pathname !== "/v1/apps/p/r2/FILES/objects") {
        return `GET went to ${get.method} ${get.pathname}`;
      }
      if (new URL(get.url).searchParams.get("key") !== key) {
        return `GET key decoded to ${JSON.stringify(new URL(get.url).searchParams.get("key"))}`;
      }
      if (got?.contentType !== "image/png") return `GET contentType was ${got?.contentType}`;

      await r2Call(
        "deleteR2Object",
        Sproutboat.deleteR2Object({ project: "p", bucket: "FILES", key }),
      );
      const del = r2Seen[r2Seen.length - 1]!;
      if (del.method !== "DELETE" || del.pathname !== "/v1/apps/p/r2/FILES/objects") {
        return `DELETE went to ${del.method} ${del.pathname}`;
      }
      if (new URL(del.url).searchParams.get("key") !== key) {
        return `DELETE key decoded to ${JSON.stringify(new URL(del.url).searchParams.get("key"))}`;
      }
      return undefined;
    },
  );
}

// ---------------------------------------------------------------------------
// Typed refusals: the six old error patches, module-upload-disabled by reason,
// quota refusals and the 13 documented 429s, with status-class fallbacks.

type ErrorScenario = {
  name: string;
  call: (sdk: any) => any;
  status: number;
  body: unknown;
  expected: string;
};

const createBuildInput = {
  project: "p",
  source_sha256: sha,
  kind: "generated",
  build: { v: 1, name: "p", cli: { version: "x" } },
};

const errorScenarios: ErrorScenario[] = [
  {
    name: "createBuild 409 route-taken",
    call: (s) => s.createBuild(createBuildInput),
    status: 409,
    body: { error: "route taken", reason: "route-taken", path: "hosts" },
    expected: "RouteTaken",
  },
  {
    name: "createBuild 409 source-missing",
    call: (s) => s.createBuild(createBuildInput),
    status: 409,
    body: { error: "source not uploaded", reason: "source-missing" },
    expected: "SourceMissing",
  },
  {
    name: "createBuild 403 host-not-yours",
    call: (s) => s.createBuild(createBuildInput),
    status: 403,
    body: { error: "no", reason: "host-not-yours", path: "hosts" },
    expected: "HostNotYours",
  },
  {
    name: "createBuild 403 quota-apps",
    call: (s) => s.createBuild(createBuildInput),
    status: 403,
    body: { error: "quota", reason: "quota-apps", limit: 3, used: 3 },
    expected: "QuotaApps",
  },
  {
    name: "putApp 409 route-taken",
    call: (s) => s.putApp({ project: "p", spec: {} }),
    status: 409,
    body: { error: "route taken", reason: "route-taken", path: "hosts" },
    expected: "RouteTaken",
  },
  {
    name: "patchRoutes 403 host-not-yours",
    call: (s) => s.patchRoutes({ project: "p", add: ["a.b"] }),
    status: 403,
    body: { error: "no", reason: "host-not-yours", path: "hosts" },
    expected: "HostNotYours",
  },
  {
    name: "putAssetManifest 409 blobs-missing",
    call: (s) => s.putAssetManifest({ sha256: sha, files: {} }),
    status: 409,
    body: { error: "blobs missing", reason: "blobs-missing", missing: [sha], missing_count: 1 },
    expected: "BlobsMissing",
  },
  {
    name: "deleteDomain 409 domain-in-use",
    call: (s) => s.deleteDomain({ host: "a.example.com" }),
    status: 409,
    body: { error: "busy", reason: "domain-in-use" },
    expected: "DomainInUse",
  },
  {
    name: "putApp 403 module-upload-disabled with reason",
    call: (s) => s.putApp({ project: "p", spec: {} }),
    status: 403,
    body: { error: "module-upload-disabled", reason: "module-upload-disabled", message: "limited" },
    expected: "ModuleUploadDisabled",
  },
  {
    name: "putApp 403 module-upload-disabled body without reason falls back to Forbidden",
    call: (s) => s.putApp({ project: "p", spec: {} }),
    status: 403,
    body: { error: "module-upload-disabled", message: "limited" },
    expected: "Forbidden",
  },
  {
    name: "createBuild 429 quota-builds",
    call: (s) => s.createBuild(createBuildInput),
    status: 429,
    body: { error: "q", reason: "quota-builds", limit: 20, used: 20, retry_after_s: 11160 },
    expected: "QuotaBuilds",
  },
  {
    name: "createBuild 429 team-hourly-limit",
    call: (s) => s.createBuild(createBuildInput),
    status: 429,
    body: { error: "q", reason: "team-hourly-limit", limit: 20, used: 20, retry_after_s: 60 },
    expected: "TeamHourlyLimit",
  },
  {
    name: "createBuild 429 team-queue-full",
    call: (s) => s.createBuild(createBuildInput),
    status: 429,
    body: { error: "q", reason: "team-queue-full" },
    expected: "TeamQueueFull",
  },
  {
    name: "createBuild 429 key-rate-limited",
    call: (s) => s.createBuild(createBuildInput),
    status: 429,
    body: { error: "q", reason: "key-rate-limited", retry_after_s: 3 },
    expected: "KeyRateLimited",
  },
  {
    name: "createBuild 429 unknown reason falls back to TooManyRequests",
    call: (s) => s.createBuild(createBuildInput),
    status: 429,
    body: { error: "q", reason: "something-new" },
    expected: "TooManyRequests",
  },
  {
    name: "createBuild 409 unknown reason falls back to Conflict",
    call: (s) => s.createBuild(createBuildInput),
    status: 409,
    body: { error: "x", reason: "something-new" },
    expected: "Conflict",
  },
  {
    name: "getApp 404",
    call: (s) => s.getApp({ project: "p" }),
    status: 404,
    body: { error: "not found", reason: "not-found" },
    expected: "NotFound",
  },
  {
    name: "listBuilds 400 invalid",
    call: (s) => s.listBuilds({ project: "p" }),
    status: 400,
    body: { error: "bad", reason: "invalid", path: "limit" },
    expected: "Invalid",
  },
];

const errorServer = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch(request) {
    const url = new URL(request.url);
    const scenario = errorScenarios[Number(url.pathname.split("/")[1])];
    if (!scenario) return new Response("no scenario", { status: 500 });
    const text = typeof scenario.body === "string" ? scenario.body : JSON.stringify(scenario.body);
    return new Response(text, {
      status: scenario.status,
      headers: {
        "content-type": typeof scenario.body === "string" ? "text/plain" : "application/json",
      },
    });
  },
});

for (const [index, scenario] of errorScenarios.entries()) {
  await check(`error ${scenario.name} -> ${scenario.expected}`, async () => {
    const layer = clientLayer(`http://127.0.0.1:${errorServer.port}/${index}`);
    const result: any = await Effect.runPromise(
      withRetryOff(scenario.call(Sproutboat)).pipe(
        Effect.map(() => ({ ok: true as const })),
        Effect.catch((error: any) => Effect.succeed({ ok: false as const, error })),
        Effect.provide(layer),
      ) as any,
    );
    if (result.ok) return `call succeeded, expected ${scenario.expected}`;
    const tag = failureTag(result.error);
    return tag === scenario.expected ? undefined : `got ${tag}, expected ${scenario.expected}`;
  });
}

// ---------------------------------------------------------------------------
// Build events stream: SSE whole-event envelopes, keepalive, terminal done.

const SSE_FRAMES = [
  'event: state\ndata: {"state":"queued","position":1,"waiting":null,"expected_s":60,"estimated_start_s":0,"starved":false}\n\n',
  ": keepalive\n\n",
  'id: 7\nevent: log\ndata: {"text":"hi\\n","parts":[{"step":"compile","text":"hi"}]}\n\n',
  'event: done\ndata: {"id":"b1","project":"p","state":"ready"}\n\n',
  'event: log\ndata: {"text":"never read\\n","parts":[]}\n\n',
].join("");

let streamRequests = 0;
const streamServer = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch(request) {
    streamRequests++;
    const url = new URL(request.url);
    if (!url.pathname.endsWith("/v1/builds/b1/events")) {
      return new Response("unexpected path " + url.pathname, { status: 404 });
    }
    return new Response(SSE_FRAMES, { headers: { "content-type": "text/event-stream" } });
  },
});

const streamLayer = clientLayer(`http://127.0.0.1:${streamServer.port}`);

const collectStream = async (stream: any) => {
  const result: any = await Effect.runPromise(
    (Stream.runCollect(stream) as any).pipe(
      withRetryOff as any,
      Effect.map((chunk: any) => ({ ok: true as const, frames: [...chunk] })),
      Effect.catch((error: any) => Effect.succeed({ ok: false as const, tag: failureTag(error) })),
      Effect.provide(streamLayer),
    ) as any,
  );
  return result;
};

const expectedFrames = [
  ["state", null],
  ["log", "7"],
  ["done", "7"],
];

const framesOf = (frames: any[]) =>
  frames.map((frame) => [frame?.event ?? null, frame?.id ?? null]);

await check("streamBuildEvents is generated with stock Distilled", async () => {
  if (typeof Sproutboat.streamBuildEvents !== "function") {
    return "streamBuildEvents operation is absent from the generated SDK";
  }
  return undefined;
});

if (typeof Sproutboat.streamBuildEvents === "function") {
  await check(
    "streamBuildEvents call streams envelope frames, skips keepalive, stops after done",
    async () => {
      streamRequests = 0;
      const result = await collectStream(Sproutboat.streamBuildEvents({ id: "b1" }));
      if (!result.ok) return `stream failed with ${result.tag}`;
      const mismatch = expectEqual(framesOf(result.frames), expectedFrames);
      if (mismatch) return mismatch;
      const [state, logEvent, done] = result.frames as any[];
      if (state?.data?.state !== "queued")
        return `state frame data was ${JSON.stringify(state?.data)}`;
      if (logEvent?.data?.text !== "hi\n")
        return `log frame data was ${JSON.stringify(logEvent?.data)}`;
      if (done?.data?.state !== "ready") return `done frame data was ${JSON.stringify(done?.data)}`;
      if (streamRequests !== 1) return `expected 1 stream request, saw ${streamRequests}`;
      return undefined;
    },
  );

  await check("streamBuildEvents.stream is the same stream", async () => {
    const call = Sproutboat.streamBuildEvents as any;
    if (typeof call.stream !== "function") return "streamBuildEvents.stream is absent";
    const result = await collectStream(call.stream({ id: "b1" }));
    if (!result.ok) return `stream failed with ${result.tag}`;
    return expectEqual(framesOf(result.frames), expectedFrames);
  });
}

// ---------------------------------------------------------------------------
// Report.

r2Server.stop(true);
errorServer.stop(true);
streamServer.stop(true);

const failed = results.filter((result) => !result.ok);
if (args.includes("--json")) {
  console.log(JSON.stringify({ sdk: sdkPath, results }, null, 2));
} else {
  for (const result of results) {
    console.log(`${result.ok ? "✓" : "✗"} ${result.name}${result.ok ? "" : `: ${result.detail}`}`);
  }
  console.log(
    `\ndistilled contract tests: ${results.length - failed.length}/${results.length} passed${
      failed.length > 0 ? ` (${failed.length} failed)` : ""
    }`,
  );
}
process.exit(failed.length > 0 ? 1 : 0);
