import { buildInputOf } from "@alchemy.run/sproutboat/internal/Build";
import {
  compatibilityDate,
  compatibilityDateOf,
  isValidAppName,
  moduleType,
  toAppName,
  toWireBindings,
} from "@alchemy.run/sproutboat/Metadata";
import { unsupportedProps } from "@alchemy.run/sproutboat/Worker";
import { describe, expect, it } from "@alchemy.run/test";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";

const input = (overrides: Partial<Parameters<typeof toWireBindings>[0]> = {}) => ({
  bindings: [],
  env: undefined,
  project: "my-app",
  ...overrides,
});

describe("toWireBindings", { tags: ["unit", "provider:sproutboat"] }, () => {
  it("lowers env by shape: string, secret, JSON", () => {
    const result = toWireBindings(
      input({ env: { MODE: "prod", KEY: Redacted.make("shh"), CONF: { a: 1 }, GONE: undefined } }),
    );
    expect(result.unsupported).toEqual([]);
    expect(result.bindings).toEqual([
      { type: "plain_text", name: "MODE", text: "prod" },
      { type: "secret_text", name: "KEY", text: "shh" },
      { type: "json", name: "CONF", json: { a: 1 } },
    ]);
  });

  it("does not repeat an env value a binding already carries", () => {
    const result = toWireBindings(
      input({
        bindings: [{ type: "plain_text", name: "MODE", text: "bound" }],
        env: { MODE: "env" },
      }),
    );
    expect(result.bindings).toEqual([{ type: "plain_text", name: "MODE", text: "bound" }]);
  });

  it("sends a storage binding as its name: Sproutboat gives each app its own store per binding name", () => {
    const result = toWireBindings(
      input({
        bindings: [
          { type: "kv_namespace", name: "KV" },
          { type: "d1", name: "DB", database: "app-db" },
          { type: "r2_bucket", name: "BUCKET" },
          { type: "queue", name: "JOBS", queue: "jobs" },
          { type: "service", name: "AUTH", service: "auth-app" },
        ],
      }),
    );
    expect(result.bindings).toEqual([
      { type: "kv_namespace", name: "KV" },
      { type: "d1", name: "DB" },
      { type: "r2_bucket", name: "BUCKET" },
      { type: "queue", name: "JOBS", queue_name: "jobs" },
      { type: "service", name: "AUTH", service: "auth-app" },
    ]);
  });

  it("refuses a service binding to a named entrypoint or with props instead of reaching the default export", () => {
    const result = toWireBindings(
      input({
        bindings: [
          { type: "service", name: "PLAIN", service: "auth-app" },
          { type: "service", name: "AUTH_Gateway", service: "auth-app", entrypoint: "Gateway" },
          { type: "service", name: "AUTH_Props", service: "auth-app", props: { tenant: "acme" } },
        ] as never,
      }),
    );
    expect(result.bindings).toEqual([{ type: "service", name: "PLAIN", service: "auth-app" }]);
    expect(result.unsupported).toHaveLength(2);
    expect(result.unsupported[0]).toContain("AUTH_Gateway");
    expect(result.unsupported[0]).toContain("named entrypoint");
    expect(result.unsupported[1]).toContain("AUTH_Props");
  });

  it("collects the Durable Object classes this Worker hosts and strips Alchemy-only hints", () => {
    const result = toWireBindings(
      input({
        bindings: [
          { type: "durable_object_namespace", name: "ROOMS", className: "Room", storage: "sqlite" },
          { type: "durable_object_namespace", name: "ROOMS2", className: "Room" },
        ],
      }),
    );
    expect(result.durableObjectClasses).toEqual(["Room"]);
    expect(result.bindings[0]).toEqual({
      type: "durable_object_namespace",
      name: "ROOMS",
      class_name: "Room",
    });
  });

  it("refuses a Durable Object class with legacy storage, and a secret nested in JSON", () => {
    const result = toWireBindings(
      input({
        bindings: [
          { type: "durable_object_namespace", name: "OLD", className: "Old", storage: "legacy-kv" },
        ],
        env: { CONFIG: { token: Redacted.make("shh") } },
      }),
    );
    expect(result.bindings).toEqual([]);
    expect(result.unsupported).toHaveLength(2);
    expect(result.unsupported[0]).toContain("legacy-kv");
    expect(result.unsupported[1]).toContain("CONFIG");
  });

  it("refuses what Sproutboat cannot take, instead of dropping it", () => {
    const result = toWireBindings(
      input({
        bindings: [
          { type: "service", name: "ME", service: "my-app" },
          { type: "ai", name: "AI" },
          { type: "durable_object_namespace", name: "OTHER", className: "X", scriptName: "other" },
          { type: "d1", name: "DB", database: "app-db", migrations: { dir: "./migrations" } },
        ] as never,
      }),
    );
    expect(result.bindings).toEqual([]);
    expect(result.unsupported).toHaveLength(4);
    expect(result.unsupported[0]).toContain("itself");
    expect(result.unsupported[3]).toContain("migrations");
  });

  it("sends a queue consumer name beside the queue binding", () => {
    const result = toWireBindings(
      input({ bindings: [{ type: "queue", name: "JOBS", queue: "app-jobs" }] }),
    );
    expect(result.bindings).toEqual([{ type: "queue", name: "JOBS", queue_name: "app-jobs" }]);
  });
});

describe("unsupportedProps", { tags: ["unit", "provider:sproutboat"] }, () => {
  it("accepts Durable Objects and plain props", () => {
    expect(unsupportedProps({ exports: { Counter: { kind: "durable-object" } } } as never)).toEqual(
      [],
    );
  });

  it("refuses the named entrypoints an Effect Worker lists, and prewarm", () => {
    const refused = unsupportedProps({
      exports: {
        Gateway: { kind: "entrypoint", shape: {}, services: {} },
        Counter: { kind: "durable-object" },
      },
      prewarm: true,
    } as never);
    expect(refused).toHaveLength(2);
    expect(refused[0]).toContain("Gateway");
    expect(refused[0]).not.toContain("Counter");
    expect(refused[1]).toContain("prewarm");
  });
});

describe(
  "unsupportedProps of a Worker that is not typed",
  { tags: ["unit", "provider:sproutboat"] },
  () => {
    it("names every Cloudflare setting the provider does not deploy", () => {
      const refused = unsupportedProps({
        main: "./worker.ts",
        assets: { directory: "./public" },
        routes: [{ pattern: "example.com/*" }],
        domain: "example.com",
        limits: { cpuMs: 10 },
        observability: { enabled: true },
        logpush: false,
        prewarm: true,
        workersDev: false,
        entrypoints: { Admin: {} },
        tags: ["a"],
      } as never);
      for (const name of [
        "assets",
        "routes",
        "domain",
        "limits",
        "observability",
        "logpush",
        "prewarm",
        "workersDev",
        "entrypoints",
        "tags",
      ]) {
        expect(refused.some((message) => message.includes(`\`${name}\``))).toBe(true);
      }
      // The Cloud has per-app limits; what the provider does not do is set them.
      expect(refused.join(" ")).not.toContain("fixed per plan");
    });

    it("refuses a key that is not a prop of Sproutboat.Worker, without a list that needs upkeep", () => {
      const refused = unsupportedProps({
        main: "./worker.ts",
        futureCloudflareProp: true,
        script: "export default {}",
      } as never);
      expect(refused).toHaveLength(2);
      expect(refused.some((message) => message.includes("`futureCloudflareProp`"))).toBe(true);
      expect(refused.some((message) => message.includes("`script`"))).toBe(true);
    });

    it("accepts what Sproutboat.Worker has", () => {
      expect(
        unsupportedProps({
          main: "./worker.ts",
          name: "my-app",
          env: { GREETING: "hello" },
          crons: ["0 0 * * *"],
          compatibility: { date: "2026-12-01" },
          consumes: { JOBS: true },
        }),
      ).toEqual([]);
    });
  },
);

describe("buildInputOf", { tags: ["unit", "provider:sproutboat"] }, () => {
  const stack = { name: "s", stage: "t" };
  const build = (props: Record<string, unknown>) =>
    Effect.runPromise(Effect.result(buildInputOf({ id: "Api", props: props as never, stack })));

  it("builds a Worker written without Effect unminified, unless it says otherwise", async () => {
    const plain = await build({ main: "./w.ts", isExternal: true });
    expect(plain._tag === "Success" && plain.success.extraOptions?.output?.minify).toBe(false);
    const explicit = await build({
      main: "./w.ts",
      isExternal: true,
      build: { output: { minify: true } },
    });
    expect(explicit._tag === "Success" && explicit.success.extraOptions?.output?.minify).toBe(true);
    const effect = await build({ main: "./w.ts" });
    expect(effect._tag === "Success" && effect.success.extraOptions).toBeUndefined();
  });

  it("builds for the date the upload carries", async () => {
    const result = await build({ main: "./w.ts", compatibility: { date: "2026-08-31" } });
    expect(result._tag === "Success" && result.success.compatibility.date).toBe("2026-11-18");
  });

  it("fails with a typed error instead of throwing", async () => {
    expect((await build({}))._tag).toBe("Failure");
    const flag = await build({
      main: "./w.ts",
      compatibility: { flags: ["no_handle_cross_request_promise_resolution"] },
    });
    expect(flag._tag).toBe("Failure");
  });
});

describe("module types", { tags: ["unit", "provider:sproutboat"] }, () => {
  it("maps a Worker bundle's files to the module types the Cloud takes", () => {
    expect(moduleType({ path: "index.js" })).toEqual("esm");
    expect(moduleType({ path: "chunk-abc.mjs" })).toEqual("esm");
    expect(moduleType({ path: "legacy.cjs" })).toEqual("cjs");
    expect(moduleType({ path: "index.js.map" })).toEqual("sourcemap");
    expect(moduleType({ path: "page.html" })).toEqual("text");
    expect(moduleType({ path: "readme.md", type: "Text" })).toEqual("text");
    expect(moduleType({ path: "blob.bin" })).toBeUndefined();
    expect(moduleType({ path: "mod.wasm", type: "CompiledWasm" })).toBeUndefined();
  });
});

describe("names and dates", { tags: ["unit", "provider:sproutboat"] }, () => {
  it("never deploys with a compatibility date older than the Cloud accepts", () => {
    expect(compatibilityDate("2026-08-31")).toEqual("2026-11-18");
    expect(compatibilityDate("2026-12-01")).toEqual("2026-12-01");
  });

  it("raises a compatibility date the Cloud refuses, and says which date it replaced", () => {
    expect(compatibilityDateOf("2026-11-18")).toEqual({
      date: "2026-11-18",
      raisedFrom: undefined,
    });
    expect(compatibilityDateOf("2026-12-01")).toEqual({
      date: "2026-12-01",
      raisedFrom: undefined,
    });
    expect(compatibilityDateOf("2024-09-23")).toEqual({
      date: "2026-11-18",
      raisedFrom: "2024-09-23",
    });
    expect(compatibilityDate("2024-09-23")).toEqual("2026-11-18");
  });

  it("turns a physical name into a valid app name", () => {
    expect(toAppName("My_Stack-Test_User-Api")).toEqual("my-stack-test-user-api");
    expect(isValidAppName("my-app")).toBe(true);
    expect(isValidAppName("My_App")).toBe(false);
    expect(isValidAppName("-app")).toBe(false);
    expect(isValidAppName("ab")).toBe(false);
  });
});

describe("toWireBindings for local dev", { tags: ["unit", "provider:sproutboat"] }, () => {
  const local = (bindings: unknown[]) =>
    toWireBindings(input({ bindings: bindings as never, local: true }));

  it("pins a D1 database to the file the provider migrates, and leaves every other store the engine's own", () => {
    const result = local([
      { type: "kv_namespace", name: "KV" },
      { type: "d1", name: "PLAIN", database: "plain-db" },
      { type: "d1", name: "DB", database: "app-db", migrations: { dir: "./migrations" } },
      { type: "queue", name: "JOBS", queue: "jobs" },
      { type: "durable_object_namespace", name: "ROOMS", className: "Room" },
    ]);
    expect(result.unsupported).toEqual([]);
    expect(result.bindings).toEqual([
      { type: "kv_namespace", name: "KV" },
      { type: "d1", name: "PLAIN" },
      { type: "d1", name: "DB", id: "dev:app-db" },
      { type: "queue", name: "JOBS", queue_name: "jobs" },
      { type: "durable_object_namespace", name: "ROOMS", class_name: "Room" },
    ]);
  });

  it("refuses what the engine does not run, with a message, instead of sending it somewhere else", () => {
    const result = local([{ type: "service", name: "AUTH", service: "auth-app" }]);
    expect(result.bindings).toEqual([]);
    expect(result.unsupported).toHaveLength(1);
    expect(result.unsupported[0]).toContain("service bindings");
  });
});
