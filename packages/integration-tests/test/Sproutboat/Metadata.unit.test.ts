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
import * as Redacted from "effect/Redacted";

const input = (overrides: Partial<Parameters<typeof toWireBindings>[0]> = {}) => ({
  bindings: [],
  env: undefined,
  project: "my-app",
  selfUrl: "https://my-app.team.sproutboat.app",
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

  it("sends snake_case keys and drops the account-level ids Sproutboat ignores", () => {
    const result = toWireBindings(
      input({
        bindings: [
          { type: "kv_namespace", name: "KV", namespaceId: "abc" },
          { type: "d1", name: "DB", databaseId: "def" },
          { type: "r2_bucket", name: "BUCKET", bucketName: "ghi", jurisdiction: "eu" },
          { type: "queue", name: "JOBS", queueName: "jobs" },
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

  it("refuses a Durable Object rename or transfer instead of dropping the hint", () => {
    const result = toWireBindings(
      input({
        bindings: [
          { type: "durable_object_namespace", name: "A", className: "New", renamedFrom: "Old" },
          { type: "durable_object_namespace", name: "B", className: "B", transferredFrom: "x" },
        ] as never,
      }),
    );
    expect(result.unsupported).toHaveLength(2);
    expect(result.unsupported[0]).toContain("renamed_from");
  });

  it("lowers the Worker's own URL and refuses what Sproutboat cannot take", () => {
    const result = toWireBindings(
      input({
        bindings: [
          { type: "self_url", name: "SELF" },
          { type: "self_service", name: "ME" },
          { type: "ai", name: "AI" },
          { type: "durable_object_namespace", name: "OTHER", className: "X", scriptName: "other" },
        ] as never,
      }),
    );
    expect(result.bindings).toEqual([
      { type: "plain_text", name: "SELF", text: "https://my-app.team.sproutboat.app" },
    ]);
    expect(result.unsupported).toHaveLength(3);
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

  it("keeps the dev ids the local providers mint, and names a D1 database by `id` as the engine does", () => {
    const result = local([
      { type: "kv_namespace", name: "KV", namespaceId: "dev:kv-1" },
      { type: "d1", name: "DB", databaseId: "dev:db-1" },
      { type: "queue", name: "JOBS", queueName: "jobs", queueId: "dev:q-1" },
      { type: "durable_object_namespace", name: "ROOMS", className: "Room", namespaceId: "x-Room" },
    ]);
    expect(result.unsupported).toEqual([]);
    expect(result.bindings).toEqual([
      { type: "kv_namespace", name: "KV", namespace_id: "dev:kv-1" },
      { type: "d1", name: "DB", id: "dev:db-1" },
      { type: "queue", name: "JOBS", queue_name: "jobs" },
      { type: "durable_object_namespace", name: "ROOMS", class_name: "Room" },
    ]);
  });

  it("refuses what the engine does not run, with a message, instead of sending it somewhere else", () => {
    const result = local([
      { type: "kv_namespace", name: "REAL_KV", namespaceId: "0123456789abcdef0123456789abcdef" },
      { type: "queue", name: "REAL_Q", queueName: "q", queueId: "0123" },
      { type: "service", name: "AUTH", service: "auth-app" },
    ]);
    expect(result.bindings).toEqual([]);
    expect(result.unsupported).toHaveLength(3);
    expect(result.unsupported[0]).toContain("Alchemy.remote()");
    expect(result.unsupported[2]).toContain("service bindings");
  });
});
