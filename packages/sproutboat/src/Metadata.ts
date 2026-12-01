import type { WorkerBinding } from "@alchemy.run/cloudflare/Workers/WorkerBinding";
import * as Data from "effect/Data";
import * as Redacted from "effect/Redacted";

/**
 * Sproutboat Cloud takes the metadata of a Cloudflare script upload with a
 * `kind: "bundle"` build, so the Worker's bindings are sent in the wire shape
 * Cloudflare uses (snake_case keys).
 */
export type WireBinding = { type: string; name: string; [key: string]: unknown };

/** Binding types Sproutboat Cloud takes in the metadata of a bundle build. */
export const SUPPORTED_BINDING_TYPES: ReadonlySet<string> = new Set([
  "kv_namespace",
  "d1",
  "r2_bucket",
  "queue",
  "durable_object_namespace",
  "service",
  "plain_text",
  "secret_text",
  "json",
]);

/** Oldest compatibility date Sproutboat Cloud accepts for an Alchemy (Effect) Worker bundle. */
export const MIN_COMPATIBILITY_DATE = "2026-11-18";

export class UnsupportedWorkerConfig extends Data.TaggedError("SproutboatUnsupportedWorkerConfig")<{
  readonly message: string;
}> {}

const snake = (key: string) => key.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);

const toSnakeKeys = (binding: Record<string, unknown>): WireBinding =>
  Object.fromEntries(
    Object.entries(binding)
      .filter(([, value]) => value !== undefined)
      .map(([key, value]) => [
        snake(key),
        Redacted.isRedacted(value) ? Redacted.value(value) : value,
      ]),
  ) as WireBinding;

/**
 * The raw text of a `Redacted` env value, or `undefined` for any other value.
 * Alchemy also carries redacted values across the plan/runtime boundary as a
 * `{ _tag: "Redacted", value }` marker.
 */
const secretText = (value: unknown): string | undefined => {
  if (Redacted.isRedacted(value)) {
    const inner = Redacted.value(value);
    return typeof inner === "string" ? inner : undefined;
  }
  if (
    typeof value === "object" &&
    value !== null &&
    (value as { _tag?: unknown })._tag === "Redacted" &&
    typeof (value as { value?: unknown }).value === "string"
  ) {
    return (value as { value: string }).value;
  }
  return undefined;
};

/**
 * Sproutboat gives every app its own private KV namespace, D1 database and R2
 * bucket per binding name and ignores the Cloudflare account-level id a
 * binding pins, so those ids are not sent.
 */
const CLOUDFLARE_ACCOUNT_IDS: Record<string, readonly string[]> = {
  kv_namespace: ["namespace_id"],
  d1: ["database_id", "id"],
  durable_object_namespace: ["namespace_id"],
  r2_bucket: ["bucket_name", "jurisdiction"],
};

export interface WireBindingInput {
  /** `b.data.bindings` of every binding on the Worker, as Alchemy collected them. */
  readonly bindings: readonly WorkerBinding[];
  /** `props.env` merged with the env the bindings contribute. */
  readonly env: Record<string, unknown> | undefined;
  /** The app name. A service binding to the app itself is not supported. */
  readonly project: string;
  /** `https://<project>.<team>.sproutboat.app`, for `Worker.URL` bindings. */
  readonly selfUrl: string | undefined;
}

export interface WireBindingResult {
  readonly bindings: WireBinding[];
  /** One message per binding or env value Sproutboat Cloud cannot take. */
  readonly unsupported: string[];
  /** Durable Object classes this Worker hosts, in declaration order. */
  readonly durableObjectClasses: string[];
}

/**
 * Lower Alchemy's bindings and `env` into the `bindings` of a bundle build's
 * metadata. Pure: the same input always gives the same output.
 */
export const toWireBindings = (input: WireBindingInput): WireBindingResult => {
  const bindings: WireBinding[] = [];
  const unsupported: string[] = [];
  const durableObjectClasses: string[] = [];

  for (const binding of input.bindings) {
    const type = (binding as { type: string }).type;
    if (type === "r2_s3_credentials") continue; // dev-only sentinel
    if (type === "self_url") {
      if (input.selfUrl === undefined) {
        unsupported.push(`${binding.name}: the Worker's own URL is not known yet`);
      } else {
        bindings.push({ type: "plain_text", name: binding.name, text: input.selfUrl });
      }
      continue;
    }
    if (type === "self_service") {
      unsupported.push(
        `${binding.name}: a service binding to the Worker itself (Worker.Self) is not supported; Sproutboat Cloud refuses a service binding to its own app`,
      );
      continue;
    }
    if (!SUPPORTED_BINDING_TYPES.has(type)) {
      unsupported.push(
        `${binding.name}: binding type \`${type}\` is not offered by Sproutboat Cloud`,
      );
      continue;
    }
    // `WorkerBinding` is a closed union; the wire form is plain key/value data.
    const wire = toSnakeKeys(binding as unknown as Record<string, unknown>);
    if (type === "durable_object_namespace") {
      const scriptName = wire.script_name;
      if (scriptName !== undefined && scriptName !== input.project) {
        unsupported.push(
          `${binding.name}: a Durable Object class hosted by another Worker (script_name) is not supported`,
        );
        continue;
      }
      const className = wire.class_name;
      if (typeof className === "string" && !durableObjectClasses.includes(className)) {
        durableObjectClasses.push(className);
      }
      // A rename or a transfer keeps a class's data on Cloudflare. Here it would
      // become a new, empty class, so it is refused instead of dropped.
      for (const key of ["transferred_from", "renamed_from"]) {
        if (wire[key] !== undefined) {
          unsupported.push(
            `${binding.name}: \`${key}\` on a Durable Object class is not supported; Sproutboat Cloud has no class rename or transfer`,
          );
        }
      }
      // Alchemy-only storage hints: never sent.
      for (const key of ["transferred_from", "renamed_from", "storage", "host_namespace"]) {
        delete wire[key];
      }
      delete wire.script_name;
    }
    if (type === "queue") {
      delete wire.queue_id;
      delete wire.shim;
    }
    for (const key of CLOUDFLARE_ACCOUNT_IDS[type] ?? []) delete wire[key];
    bindings.push(wire);
  }

  for (const [key, value] of Object.entries(input.env ?? {})) {
    if (value === undefined) continue;
    if (bindings.some((b) => b.name === key)) continue;
    const secret = secretText(value);
    if (secret !== undefined) {
      bindings.push({ type: "secret_text", name: key, text: secret });
    } else if (typeof value === "string") {
      bindings.push({ type: "plain_text", name: key, text: value });
    } else if (value !== null && typeof value === "object" && "_tag" in value) {
      unsupported.push(`${key}: an env value of this kind is not a plain value`);
    } else {
      bindings.push({ type: "json", name: key, json: value });
    }
  }

  return { bindings, unsupported, durableObjectClasses };
};

export interface BundleFileInput {
  readonly path: string;
  readonly type?: string | undefined;
}

export type SproutboatModuleType = "esm" | "cjs" | "text" | "sourcemap";

/**
 * The module type of a file of Alchemy's Worker bundle. The Cloud takes
 * `esm`, `cjs`, `text` and `sourcemap` (UTF-8 only); `data`, `wasm` and
 * Python modules are refused.
 */
export const moduleType = (file: BundleFileInput): SproutboatModuleType | undefined => {
  if (file.path.endsWith(".map")) return "sourcemap";
  if (file.type === "Text") return "text";
  if (file.type === "Data" || file.type === "CompiledWasm") return undefined;
  if (file.path.endsWith(".cjs")) return "cjs";
  if (/\.m?js$/.test(file.path)) return "esm";
  if (/\.(txt|html|sql)$/.test(file.path)) return "text";
  return undefined;
};

/** The compatibility date to deploy with: the Worker's own, but never older than {@link MIN_COMPATIBILITY_DATE}. */
export const compatibilityDate = (date: string): string =>
  date < MIN_COMPATIBILITY_DATE ? MIN_COMPATIBILITY_DATE : date;

/**
 * A Sproutboat app name: 3 to 51 lowercase letters, digits and dashes, not
 * starting or ending with a dash. Anything else (an underscore in a stage
 * name, an upper-case logical id) becomes a dash.
 */
export const toAppName = (name: string): string =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");

export const APP_NAME_MAX_LENGTH = 51;

export const isValidAppName = (name: string): boolean =>
  /^[a-z0-9][a-z0-9-]{1,49}[a-z0-9]$/.test(name);
