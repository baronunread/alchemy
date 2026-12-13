import * as Redacted from "effect/Redacted";
import type { WorkerBinding } from "./WorkerBinding.ts";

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

/** Whether a `Redacted` is nested anywhere in `value`. */
const containsRedacted = (value: unknown, depth = 0): boolean =>
  Redacted.isRedacted(value) ||
  (depth < 16 &&
    typeof value === "object" &&
    value !== null &&
    Object.values(value).some((inner) => containsRedacted(inner, depth + 1)));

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

export interface WireBindingInput {
  /** `b.data.bindings` of every binding on the Worker, as Alchemy collected them. */
  readonly bindings: readonly WorkerBinding[];
  /** `props.env` merged with the env the bindings contribute. */
  readonly env: Record<string, unknown> | undefined;
  /** The app name. A service binding to the app itself is not supported. */
  readonly project: string;
  /**
   * Lower for the local dev engine instead of the Cloud. A D1 database with migrations is pinned to a file the provider
   * migrates, and what the engine does not run (service bindings) is refused with a message rather than sent somewhere else.
   */
  readonly local?: boolean;
}

export interface WireBindingResult {
  readonly bindings: WireBinding[];
  /** One message per binding or env value Sproutboat Cloud cannot take. */
  readonly unsupported: string[];
  /** Durable Object classes this Worker hosts, in declaration order. */
  readonly durableObjectClasses: string[];
}

/** The engine's name for the file of a D1 database whose migrations the provider applies. */
export const localDatabaseId = (database: string) => `dev:${database}`;

/**
 * Lower Alchemy's bindings and `env` into the `bindings` of a bundle build's
 * metadata. Pure: the same input always gives the same output.
 *
 * Sproutboat keeps each app's KV namespace, D1 database, R2 bucket and queues
 * private to the app, under the binding's name, so a storage binding is sent
 * as its name alone (the emitter ignores any id a binding pins).
 */
export const toWireBindings = (input: WireBindingInput): WireBindingResult => {
  const bindings: WireBinding[] = [];
  const unsupported: string[] = [];
  const durableObjectClasses: string[] = [];
  const target = input.local ? "local dev" : "Cloud";

  for (const binding of input.bindings) {
    const type = (binding as { type: string }).type;
    if (!SUPPORTED_BINDING_TYPES.has(type)) {
      unsupported.push(
        `${binding.name}: binding type \`${type}\` is not offered by Sproutboat ${target}`,
      );
      continue;
    }
    if (type === "service") {
      const service = binding as WorkerBinding.Service;
      if (input.local) {
        unsupported.push(
          `${service.name}: service bindings are not wired in Sproutboat local dev yet (the engine runs one Worker per binding set)`,
        );
        continue;
      }
      // `bindWorker(target, { entrypoint })` binds a named entrypoint, optionally with props. Sproutboat Cloud has no named
      // entrypoints, so the call would reach the default export instead.
      if (service.entrypoint !== undefined || service.props !== undefined) {
        unsupported.push(
          `${service.name}: a service binding to a named entrypoint or with props is not supported; Sproutboat Cloud serves a Worker's default export only`,
        );
        continue;
      }
      if (service.service === input.project) {
        unsupported.push(
          `${service.name}: a service binding to the Worker itself is not supported; Sproutboat Cloud refuses a service binding to its own app`,
        );
        continue;
      }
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
      // Sproutboat Cloud stores a class in SQLite. A class declared with the legacy key-value storage would be sent as a SQLite
      // class and start empty, so it is refused instead.
      if (wire.storage === "legacy-kv") {
        unsupported.push(
          `${binding.name}: a Durable Object class with \`legacy-kv\` storage is not supported; Sproutboat Cloud stores classes in SQLite`,
        );
        continue;
      }
      // Alchemy-only storage hints: never sent.
      delete wire.storage;
      delete wire.script_name;
    }
    if (type === "d1") {
      const migrations = wire.migrations;
      const database = wire.database;
      delete wire.migrations;
      delete wire.database;
      if (migrations !== undefined) {
        if (input.local && typeof database === "string") {
          // The provider migrates this file before the Worker reads it.
          wire.id = localDatabaseId(database);
        } else if (!input.local) {
          unsupported.push(
            `${binding.name}: D1 \`migrations\` are not applied by Sproutboat Cloud yet; they run in \`alchemy dev\` only. Create the tables from the Worker (\`db.exec\`), or remove \`migrations\` from the database`,
          );
          continue;
        }
      }
    }
    if (type === "queue") {
      wire.queue_name = wire.queue;
      delete wire.queue;
    }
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
    } else if (containsRedacted(value)) {
      // JSON.stringify turns a Redacted into the text "<redacted>": the app would get that, not the secret.
      unsupported.push(
        `${key}: a secret inside a JSON value is not deployed as a secret; give it an env entry of its own`,
      );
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

/** The compatibility date to deploy with, and the date the Worker asked for when it is too old. */
export interface Compatibility {
  readonly date: string;
  /** Set when the Worker's own date is older than the Cloud accepts. */
  readonly raisedFrom: string | undefined;
}

/**
 * The Cloud refuses an Effect bundle built for a date before
 * {@link MIN_COMPATIBILITY_DATE}, so an older date is raised. A raise changes
 * what the Worker runs under, so `reconcile` warns with `raisedFrom` instead
 * of doing it silently; set the Worker's date explicitly to silence it.
 */
export const compatibilityDateOf = (date: string): Compatibility =>
  date < MIN_COMPATIBILITY_DATE
    ? { date: MIN_COMPATIBILITY_DATE, raisedFrom: date }
    : { date, raisedFrom: undefined };

/** The compatibility date to deploy with: the Worker's own, but never older than {@link MIN_COMPATIBILITY_DATE}. */
export const compatibilityDate = (date: string): string => compatibilityDateOf(date).date;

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
