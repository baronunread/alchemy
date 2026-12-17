#!/usr/bin/env -S node --conditions=bun
/**
 * lint-spec — check Sproutboat's OpenAPI description for the patterns stock
 * Distilled cannot generate without a patch.
 *
 * The Sproutboat SDK (`@distilled.cloud/sproutboat` in `submodules/distilled`)
 * is generated from the published OpenAPI document by stock Distilled: it
 * carries no patch files. Every pattern below either needs a converter feature
 * upstream does not have yet, or encodes semantics in a custom extension the
 * converter ignores. A spec that passes this lint needs no patch for those
 * shapes; `scripts/check-zero-patches.ts` proves it by regenerating the SDK.
 *
 * Usage:
 *   node --conditions=bun scripts/lint-spec.ts
 *   node --conditions=bun scripts/lint-spec.ts --spec path/to/openapi.yaml
 *   node --conditions=bun scripts/lint-spec.ts --spec (...) --strict
 *
 * Without `--spec`, reads the spec mirror of the pinned distilled submodule
 * (`submodules/distilled/packages/sproutboat/specs/spec-mirror-sproutboat/specs/openapi.yaml`).
 */

import { existsSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { parse as parseYaml } from "yaml";

export type LintLevel = "error" | "warning";

export interface LintFinding {
  readonly level: LintLevel;
  readonly code: string;
  readonly where: string;
  readonly message: string;
}

/** Extensions stock Distilled's OpenAPI converter reads. */
const STOCK_EXTENSIONS = new Set(["x-sensitive", "x-nullable", "x-ms-secret"]);

/** Sproutboat extensions that are documentation only (auth, no codegen). */
const DOCUMENTATION_EXTENSIONS = new Set(["x-sproutboat-permission"]);

const OPERATION_METHODS = [
  "get",
  "put",
  "post",
  "patch",
  "delete",
  "head",
  "options",
  "trace",
] as const;
const STREAMING_MEDIA_TYPES = new Set(["text/event-stream", "application/x-ndjson"]);
const STANDARD_REQUEST_BODY_TYPES = [
  "application/json",
  "application/x-www-form-urlencoded",
  "multipart/form-data",
];

type Json = Record<string, any>;

/** Resolve a local JSON pointer `$ref` against the document. */
export const resolveRef = (spec: Json, value: unknown): any => {
  let current: any = value;
  const seen = new Set<string>();
  while (current && typeof current === "object" && typeof current.$ref === "string") {
    const ref = current.$ref as string;
    if (!ref.startsWith("#/") || seen.has(ref)) return current;
    seen.add(ref);
    let target: any = spec;
    for (const part of ref.slice(2).split("/")) {
      const key = part.replaceAll("~1", "/").replaceAll("~0", "~");
      target = target?.[key];
    }
    if (target === undefined) return current;
    current = target;
  }
  return current;
};

const schemaOf = (spec: Json, media: unknown): any => {
  const resolved = resolveRef(spec, media);
  return resolved && typeof resolved === "object" ? resolveRef(spec, resolved.schema) : undefined;
};

/** Whether a schema is an SSE envelope, `{ event, data, id? }` or a union of them. */
const isSseEnvelope = (spec: Json, schema: unknown): boolean => {
  const resolved = resolveRef(spec, schema);
  if (!resolved || typeof resolved !== "object") return false;
  const members: unknown[] = [...(resolved.oneOf ?? []), ...(resolved.anyOf ?? [])];
  if (members.length > 0) return members.every((member) => isSseEnvelope(spec, member));
  const props = Object.keys(resolved.properties ?? {});
  return (
    props.includes("data") && props.every((name) => ["event", "data", "id", "retry"].includes(name))
  );
};

const fixedString = (value: any): string | undefined => {
  if (!value || typeof value !== "object") return undefined;
  if (typeof value.const === "string") return value.const;
  if (Array.isArray(value.enum) && value.enum.length === 1 && typeof value.enum[0] === "string") {
    return value.enum[0];
  }
  return undefined;
};

const forEachOperation = (
  spec: Json,
  visit: (entry: {
    readonly method: string;
    readonly pathKey: string;
    readonly where: string;
    readonly operation: Json;
    readonly pathItem: Json;
  }) => void,
) => {
  for (const [pathKey, pathItem] of Object.entries<Json>(spec.paths ?? {})) {
    if (!pathItem || typeof pathItem !== "object") continue;
    for (const method of OPERATION_METHODS) {
      const operation = pathItem[method];
      if (!operation || typeof operation !== "object") continue;
      const opId = typeof operation.operationId === "string" ? ` (${operation.operationId})` : "";
      visit({
        method,
        pathKey,
        where: `${method.toUpperCase()} ${pathKey}${opId}`,
        operation,
        pathItem,
      });
    }
  }
};

/** Lint one parsed OpenAPI document. */
export const lintOpenApiSpec = (spec: Json): LintFinding[] => {
  const findings: LintFinding[] = [];
  const add = (level: LintLevel, code: string, where: string, message: string) => {
    findings.push({ level, code, where, message });
  };

  // ---- path templates: greedy labels and template/parameter agreement ----
  for (const pathKey of Object.keys(spec.paths ?? {})) {
    const placeholders = [...pathKey.matchAll(/\{([^{}]*)\}/g)].map((m) => m[1]!);
    for (const placeholder of placeholders) {
      if (placeholder.includes("+")) {
        add(
          "error",
          "greedy-label-syntax",
          `paths.${pathKey}`,
          `Path template uses a greedy label "{${placeholder}}". OpenAPI path templates have no "+" syntax; stock Distilled only emits "{name+}" from an allowReserved path parameter (not supported) or a Smithy patch. Make the value a query parameter instead.`,
        );
      } else if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(placeholder)) {
        add(
          "error",
          "path-param-name",
          `paths.${pathKey}`,
          `Path parameter "{${placeholder}}" is not a valid OpenAPI parameter name. Stock Distilled expects simple identifier labels.`,
        );
      }
    }
  }

  // ---- per-operation parameter and request/response checks ----
  forEachOperation(spec, ({ method, pathKey, where, operation, pathItem }) => {
    const rawParams: unknown[] = [
      ...(Array.isArray(pathItem.parameters) ? pathItem.parameters : []),
      ...(Array.isArray(operation.parameters) ? operation.parameters : []),
    ];
    const params = rawParams
      .map((param) => resolveRef(spec, param))
      .filter((param): param is Json => param && typeof param === "object");

    // allowReserved is an OpenAPI query-parameter flag; stock Distilled ignores
    // it on path parameters (a plain label encodes "/" as "%2F") and its REST
    // protocol sends query parameters through URLSearchParams.
    for (const param of params) {
      if (param.allowReserved === undefined || param.allowReserved === false) continue;
      const location =
        param.in === "path" ? "path" : param.in === "query" ? "query" : String(param.in);
      if (location === "path") {
        add(
          "error",
          "path-allow-reserved",
          where,
          `Path parameter "${param.name}" sets allowReserved: ${String(param.allowReserved)}. Stock Distilled does not read allowReserved on path parameters; it emits a plain label and encodes "/" as %2F (the old r2-object-key patch). Use a standard query parameter for values that contain slashes/reserved characters.`,
        );
      } else if (location === "query") {
        add(
          "error",
          "query-allow-reserved",
          where,
          `Query parameter "${param.name}" sets allowReserved: ${String(param.allowReserved)}. Stock Distilled's REST protocol serializes query parameters with URLSearchParams and does not honor allowReserved; values are percent-encoded.`,
        );
      }
    }

    // Path template placeholders must match the declared path parameters.
    const placeholders = new Set(
      [...pathKey.matchAll(/\{([^{}]*)\}/g)]
        .map((m) => m[1]!)
        .filter((name) => !name.includes("+")),
    );
    const declared = new Set(
      params.filter((param) => param.in === "path").map((param) => String(param.name)),
    );
    const missing = [...placeholders].filter((name) => !declared.has(name));
    const extra = [...declared].filter((name) => !placeholders.has(name));
    if (missing.length > 0 || extra.length > 0) {
      add(
        "error",
        "path-param-mismatch",
        where,
        `Path template ${pathKey} and declared path parameters disagree${
          missing.length > 0 ? `; missing: ${missing.join(", ")}` : ""
        }${extra.length > 0 ? `; extra: ${extra.join(", ")}` : ""}. Stock Distilled uses the template's labels as the operation's URI.`,
      );
    }
    for (const param of params) {
      if (param.in === "path" && param.required !== true) {
        add(
          "error",
          "path-param-not-required",
          where,
          `Path parameter "${param.name}" is not required: true. OpenAPI requires path parameters to be required; stock Distilled treats them as required labels.`,
        );
      }
    }

    // Request bodies: stock Distilled reads JSON, form and multipart bodies, and
    // (with binaryTypes on) a single body whose schema is format: binary.
    const requestBody = resolveRef(spec, operation.requestBody);
    if (requestBody && typeof requestBody === "object" && requestBody.content) {
      const content = requestBody.content as Record<string, any>;
      const types = Object.keys(content);
      const standard = types.some((type) =>
        STANDARD_REQUEST_BODY_TYPES.includes(type.split(";")[0]!.trim().toLowerCase()),
      );
      if (!standard) {
        for (const type of types) {
          const schema = schemaOf(spec, content[type]);
          if (!schema || schema.type !== "string" || schema.format !== "binary") {
            add(
              "error",
              "request-body-not-binary",
              where,
              `Request body "${type}" is not JSON/form/multipart and not a { type: string, format: binary } schema; stock Distilled will generate no body member. Declare it as format: binary.`,
            );
          }
        }
      }
    }

    // Streams: stock Distilled reads a success response whose only content is
    // text/event-stream or application/x-ndjson as a stream once the
    // serverStreaming converter option is available. A bare-string stream is
    // left as an untyped raw body (fine for line-oriented tail endpoints, not
    // for a typed stream like streamBuildEvents).
    for (const [status, rawResponse] of Object.entries<unknown>(operation.responses ?? {})) {
      const response = resolveRef(spec, rawResponse);
      if (!response || typeof response !== "object") continue;
      const content = (response.content ?? {}) as Record<string, any>;
      const types = Object.keys(content);
      const streaming = types.filter((type) =>
        STREAMING_MEDIA_TYPES.has(type.split(";")[0]!.trim().toLowerCase()),
      );
      if (status.startsWith("2")) {
        if (streaming.length > 0 && streaming.length < types.length) {
          add(
            "warning",
            "mixed-streaming-content",
            where,
            `Response ${status} mixes streaming content (${streaming.join(", ")}) with non-streaming content (${types
              .filter((type) => !streaming.includes(type))
              .join(
                ", ",
              )}); stock Distilled treats a response as a stream only when every content type is a stream.`,
          );
        }
        if (streaming.length > 0 && streaming.length === types.length) {
          const media = content[streaming[0]!];
          const schema = schemaOf(spec, media);
          if (!schema) {
            add(
              "error",
              "stream-no-schema",
              where,
              `Streaming response ${status} (${streaming.join(", ")}) has no schema; stock Distilled cannot type its messages.`,
            );
          } else if (schema.type === "string") {
            add(
              "warning",
              "raw-sse-string",
              where,
              `Streaming response ${status} has a bare string schema; stock Distilled leaves it as an untyped body, not a typed message stream (expected for line-oriented tail streams, not for streamBuildEvents).`,
            );
          } else if (streaming[0]!.split(";")[0]!.trim().toLowerCase() === "text/event-stream") {
            add(
              "warning",
              isSseEnvelope(spec, schema) ? "sse-envelope-stream" : "sse-stream-schema",
              where,
              isSseEnvelope(spec, schema)
                ? `Streaming response ${status} describes whole SSE events ({ event, data, id? }); without a patch it needs stock Distilled's serverStreaming converter support and envelope SSE framing.`
                : `Streaming response ${status} describes one stream message; without a patch it needs stock Distilled's serverStreaming converter support and matching SSE framing.`,
            );
          }
        }
      } else {
        if (types.length === 0) {
          add(
            "warning",
            "error-response-no-schema",
            where,
            `Error response ${status} has no content schema; stock Distilled can type it only as its status class.`,
          );
        }
        const json = content["application/json"];
        if (json) {
          const schema = schemaOf(spec, json);
          if (schema && typeof schema === "object") {
            const discriminator = schema.discriminator;
            if (discriminator && discriminator.propertyName !== "reason") {
              add(
                "error",
                "error-discriminator-not-reason",
                where,
                `Error response ${status} discriminates on "${String(
                  discriminator.propertyName,
                )}"; the Sproutboat SDK is generated with errorDiscriminator: "reason", so this response will stay the status class.`,
              );
            }
            for (const arm of schema.oneOf ?? schema.anyOf ?? []) {
              const armSchema = resolveRef(spec, arm);
              const armDiscriminator = armSchema?.discriminator;
              if (armDiscriminator && armDiscriminator.propertyName !== "reason") {
                add(
                  "error",
                  "error-discriminator-not-reason",
                  where,
                  `Error response ${status} has an arm discriminating on "${String(
                    armDiscriminator.propertyName,
                  )}"; the SDK discriminates on "reason".`,
                );
              }
            }
          }
        }
      }
    }
  });

  // ---- error schemas: the code belongs in `reason`, not only in `error` ----
  for (const [name, schema] of Object.entries<Json>(spec.components?.schemas ?? {})) {
    const properties = schema?.properties;
    if (!properties || typeof properties !== "object") continue;
    if (fixedString(properties.error) !== undefined && properties.reason === undefined) {
      add(
        "error",
        "error-code-not-in-reason",
        `components.schemas.${name}`,
        `Schema ${name} fixes its code in "error" with no "reason" property. The SDK is generated with errorDiscriminator: "reason"; add a fixed "reason" like every other refusal (the old module-upload-disabled patch existed for this).`,
      );
    }
  }

  // ---- custom x-* semantics ----
  const unknownExtensions = new Map<string, string[]>();
  const nonBooleanNullable: string[] = [];
  const walkExtensions = (value: unknown, pointer: string) => {
    if (Array.isArray(value)) {
      value.forEach((item, index) => walkExtensions(item, `${pointer}[${index}]`));
      return;
    }
    if (!value || typeof value !== "object") return;
    for (const [key, child] of Object.entries<unknown>(value)) {
      const childPointer = `${pointer}/${key}`;
      if (key.startsWith("x-")) {
        if (key === "x-sensitive") {
          if (child !== true) {
            add(
              "error",
              "x-sensitive-not-true",
              pointer || "/",
              `"x-sensitive" is ${JSON.stringify(
                child,
              )}; stock Distilled treats a member as sensitive only when x-sensitive is exactly true.`,
            );
          }
        } else if (key === "x-nullable") {
          if (typeof child !== "boolean") nonBooleanNullable.push(childPointer);
        } else if (STOCK_EXTENSIONS.has(key)) {
          // read by stock Distilled
        } else if (DOCUMENTATION_EXTENSIONS.has(key)) {
          if (typeof child !== "string") {
            add(
              "warning",
              "x-permission-not-string",
              pointer || "/",
              `"${key}" is ${JSON.stringify(child)}; it is documentation only and should be a permission string.`,
            );
          }
        } else {
          const locations = unknownExtensions.get(key) ?? [];
          locations.push(childPointer);
          unknownExtensions.set(key, locations);
        }
      }
      walkExtensions(child, childPointer);
    }
  };
  walkExtensions(spec, "");
  for (const location of nonBooleanNullable) {
    add(
      "error",
      "x-nullable-not-boolean",
      location,
      `"x-nullable" must be a boolean; stock Distilled reads only boolean true.`,
    );
  }
  for (const [key, locations] of unknownExtensions) {
    add(
      "error",
      "unknown-x-semantics",
      locations[0]!,
      `Custom extension "${key}" (${locations.length} use${locations.length === 1 ? "" : "s"}, first at ${
        locations[0]
      }) is not read by stock Distilled. Its semantics are lost without a patch or converter/lint support; remove it or teach the converter.`,
    );
  }

  return findings;
};

/** Default spec path: the pinned distilled package's spec mirror. */
export const defaultSpecPath = (distilledDir: string): string =>
  path.join(distilledDir, "packages/sproutboat/specs/spec-mirror-sproutboat/specs/openapi.yaml");

export const parseSpecText = (text: string): Json => parseYaml(text) as Json;

export const formatFindings = (findings: readonly LintFinding[]): string[] =>
  findings.map(
    (finding) =>
      `${finding.level.toUpperCase()} [${finding.code}] ${finding.where}: ${finding.message}`,
  );

const main = () => {
  const args = process.argv.slice(2);
  const valueOf = (flag: string): string | undefined => {
    const at = args.indexOf(flag);
    return at === -1 ? undefined : args[at + 1];
  };
  const repoRoot = path.resolve(import.meta.dirname, "../../..");
  const distilledDir =
    valueOf("--distilled") ??
    process.env.SPROUTBOAT_DISTILLED_DIR ??
    path.resolve(repoRoot, "submodules/distilled");
  const specPath = valueOf("--spec") ?? defaultSpecPath(distilledDir);
  const strict = args.includes("--strict");
  if (!existsSync(specPath)) {
    console.error(
      `spec lint: spec not found at ${specPath}\n` +
        `Initialize the mirror with: git -C submodules/distilled submodule update --init --depth=1 -- packages/sproutboat/specs/spec-mirror-sproutboat\n` +
        `or pass --spec <file>.`,
    );
    process.exit(1);
  }
  const findings = lintOpenApiSpec(parseSpecText(readFileSync(specPath, "utf8")));
  for (const line of formatFindings(findings)) console.log(line);
  const errors = findings.filter((finding) => finding.level === "error").length;
  const warnings = findings.filter((finding) => finding.level === "warning").length;
  console.log(
    `\nspec lint: ${errors} error(s), ${warnings} warning(s) in ${path.relative(repoRoot, specPath)}`,
  );
  process.exit(errors > 0 || (strict && warnings > 0) ? 1 : 0);
};

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  main();
}
