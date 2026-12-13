import type { WorkerBinding } from "@alchemy.run/cloudflare/Workers/WorkerBinding";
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
  /**
   * Lower for the local dev engine instead of the Cloud. Storage is then served from the id a binding pins (`dev:<uuid>`, minted by
   * the local providers), so those ids are kept, and what the engine does not run (service bindings, `Alchemy.remote()` resources)
   * is refused with a message rather than sent somewhere else.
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
        `${binding.name}: binding type \`${type}\` is not offered by Sproutboat ${input.local ? "local dev" : "Cloud"}`,
      );
      continue;
    }
    if (input.local && type === "service") {
      unsupported.push(
        `${binding.name}: service bindings are not wired in Sproutboat local dev yet (the engine runs one Worker per binding set)`,
      );
      continue;
    }
    // `Gateway.from(Api)` and `bindWorker(target, { entrypoint })` bind a named entrypoint, optionally with props.
    // Sproutboat Cloud has no named entrypoints, so the call would reach the default export instead.
    if (type === "service") {
      const service = binding as { entrypoint?: unknown; props?: unknown };
      if (service.entrypoint !== undefined || service.props !== undefined) {
        unsupported.push(
          `${binding.name}: a service binding to a named entrypoint or with props is not supported; Sproutboat Cloud serves a Worker's default export only`,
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
    if (input.local) {
      const remote = localBindingProblem(type, wire);
      if (remote !== undefined) {
        unsupported.push(`${binding.name}: ${remote}`);
        continue;
      }
      // The engine names a D1 database by `id`, as the Cloudflare upload does; Alchemy carries it as `database_id`.
      if (type === "d1" && wire.database_id !== undefined) {
        wire.id = wire.database_id;
        delete wire.database_id;
      }
      // A Durable Object's storage is the engine's, keyed by class: Alchemy's namespace id means nothing to it.
      if (type === "durable_object_namespace") delete wire.namespace_id;
    } else {
      for (const key of CLOUDFLARE_ACCOUNT_IDS[type] ?? []) delete wire[key];
    }
    if (type === "queue") {
      delete wire.queue_id;
      delete wire.shim;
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
    } else {
      bindings.push({ type: "json", name: key, json: value });
    }
  }

  return { bindings, unsupported, durableObjectClasses };
};

const LOCAL_ID = /^dev:/;

/**
 * Why a binding cannot run in local dev, or `undefined` when it can. The local providers mint `dev:` ids; a real id means the
 * resource was piped through `Alchemy.remote()`, which the engine cannot reach.
 */
const localBindingProblem = (type: string, wire: WireBinding): string | undefined => {
  const pinned =
    type === "kv_namespace"
      ? wire.namespace_id
      : type === "d1"
        ? wire.database_id
        : type === "queue"
          ? wire.queue_id
          : undefined;
  if (typeof pinned === "string" && !LOCAL_ID.test(pinned)) {
    return `a real \`${type}\` (\`Alchemy.remote()\`) cannot be reached from Sproutboat local dev; the engine serves local storage only`;
  }
  return undefined;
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
