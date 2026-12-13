/**
 * How a Sproutboat Worker is bundled. Rolldown builds `main` with the Workers compatibility plugins, behind a generated entry
 * that imports its bridge from `@alchemy.run/sproutboat/Bridge`: a bare import of a generated entry has to resolve from the
 * project, and a project that deploys to Sproutboat has this package and nothing of Cloudflare's.
 *
 * @internal
 */
import { stripVTControlCharacters } from "node:util";
import type { AdditionalModuleRule } from "@alchemy.run/cloudflare-runtime/rolldown/options";
import type { SqlMigrationSnapshot } from "@alchemy.run/sql/Migrations/Embedded";
import * as Artifacts from "alchemy/Artifacts";
import * as Bundle from "alchemy/Bundle/Bundle";
import { isDurableObjectExport } from "alchemy/Workers/DurableObject";
import * as Shared from "alchemy/Workers/Workerd/Bundle";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import path from "pathe";
import picomatch from "picomatch";

export type ModuleRule = { type: "Text" | "Data" | "CompiledWasm"; globs: string[] };

export interface WorkerBundleOptions extends Omit<Shared.WorkerBundleOptions, "entry"> {
  entry:
    | { kind: "external" }
    | {
        kind: "effect";
        exports: Record<
          string,
          { readonly kind: string; readonly snapshot?: SqlMigrationSnapshot }
        >;
      };
  rules?: readonly ModuleRule[] | undefined;
}

/**
 * Lower the Worker's `rules` to bundler module rules: an import whose resolved file matches a rule's glob is emitted as its own
 * module, of the rule's type, instead of being loaded by rolldown. Globs match the path relative to the entry's directory
 * (`../` included), or an absolute path; `!` globs exclude across all rules. JavaScript and TypeScript are always bundled.
 */
const toModuleRules = (main: string, rules: readonly ModuleRule[] | undefined) => {
  const globs = rules?.flatMap((rule) => rule.globs) ?? [];
  const exclude = globs.filter((glob) => glob.startsWith("!")).map((glob) => glob.slice(1));
  const root = path.dirname(main);
  const isExcluded = exclude.length ? picomatch(exclude, { dot: true }) : () => false;
  const targetsOf = (id: string) => {
    const file = path.normalize(id);
    const relative = path.relative(root, file);
    const outside = relative.startsWith("../") || path.isAbsolute(relative);
    return outside ? [file, relative, file.replace(/^\//, "")] : [file, relative];
  };
  const moduleRules = (rules ?? []).flatMap((rule) => {
    const include = rule.globs.filter((glob) => !glob.startsWith("!"));
    if (include.length === 0) return [];
    const isIncluded = picomatch(include, { dot: true });
    return [
      {
        type: rule.type,
        test: (id: string) => {
          if (/\.[cm]?[jt]sx?$/.test(id)) return false;
          const targets = targetsOf(id);
          return (
            targets.some((target) => isIncluded(target)) &&
            !targets.some((target) => isExcluded(target))
          );
        },
      },
    ];
  });
  return moduleRules.length ? moduleRules : undefined;
};

/** Rolldown resolves imports to real paths, so an absolute glob under a symlink (macOS `/var` → `/private/var`) is matched by its real base. */
const realGlobs = (rules: readonly ModuleRule[] | undefined) =>
  Effect.gen(function* () {
    if (rules === undefined) return rules;
    const fs = yield* FileSystem.FileSystem;
    const real = (glob: string) => {
      const negated = glob.startsWith("!");
      const body = negated ? glob.slice(1) : glob;
      if (!path.isAbsolute(body)) return Effect.succeed(glob);
      const { base } = picomatch.scan(body);
      return fs.realPath(base).pipe(
        Effect.map((resolved) => `${negated ? "!" : ""}${resolved}${body.slice(base.length)}`),
        Effect.orElseSucceed(() => glob),
      );
    };
    return yield* Effect.forEach(rules, (rule) =>
      Effect.forEach(rule.globs, real).pipe(Effect.map((globs) => ({ ...rule, globs }))),
    );
  });

/** Point rolldown's failure to load an imported non-JavaScript file at the `rules` that upload it as a module. */
const withRulesHint = (error: Bundle.BundleError): Bundle.BundleError => {
  const errors = (
    error.cause as { errors?: Array<{ code?: string; id?: string; message?: string }> }
  )?.errors;
  const exts = (errors ?? []).flatMap((e) => {
    const message = e.message ? stripVTControlCharacters(e.message) : "";
    const file =
      e.code === "UNLOADABLE_DEPENDENCY"
        ? message.match(/Could not load (\S+)/)?.[1]
        : e.code === "PARSE_ERROR"
          ? e.id
          : e.code === "MISSING_EXPORT"
            ? message.match(/"default" is not exported by "([^"]+)"/)?.[1]
            : undefined;
    const ext = file && path.extname(file);
    return ext && !/^\.([cm]?[jt]sx?|json|css)$/.test(ext) ? [ext] : [];
  });
  if (exts.length === 0) return error;
  const unique = [...new Set(exts)];
  const rules = unique.map((ext) => `{ type: "Text", globs: ["**/*${ext}"] }`);
  return Bundle.BundleError.make({
    message: `${error.message}\nTo import these files as Worker modules, add rules: [${rules.join(", ")}] to the Worker. Sproutboat Cloud takes Text modules, not Data.`,
    cause: error.cause,
  });
};

/**
 * Export a bridge class under `name`. A name that isn't an identifier is exported by alias.
 */
const exportClass = (name: string, base: string, local: string) =>
  /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name)
    ? `export class ${name} extends ${base} {}`
    : `const ${local} = class extends ${base} {};\nexport { ${local} as ${JSON.stringify(name)} };`;

export const makeEffectVirtualEntry = (
  exports: WorkerBundleOptions["entry"] extends infer E
    ? E extends { kind: "effect"; exports: infer X }
      ? X
      : never
    : never,
  stack: { name: string; stage: string },
) => {
  const doClasses: string[] = [];
  const migrations: Record<string, SqlMigrationSnapshot> = {};
  for (const [className, entry] of Object.entries(exports)) {
    if (isDurableObjectExport(entry as never)) {
      doClasses.push(className);
    } else if (entry.kind === "sqlMigrations" && entry.snapshot !== undefined) {
      migrations[className] = entry.snapshot;
    }
  }
  const hasMigrations = Object.keys(migrations).length > 0;
  return (importPath: string) =>
    [
      `import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";`,
      `import { makeDurableObjectBridge, makeWorkerBridge${hasMigrations ? ", withSqlMigrations" : ""} } from "@alchemy.run/sproutboat/Bridge";`,
      `import entrypoint from ${JSON.stringify(importPath)};`,
      "",
      "const meta = {",
      `  entrypoint: ${hasMigrations ? `withSqlMigrations(entrypoint, ${JSON.stringify(migrations)})` : "entrypoint"},`,
      `  stack: { name: ${JSON.stringify(stack.name)}, stage: ${JSON.stringify(stack.stage)} },`,
      "};",
      "",
      "export default makeWorkerBridge(WorkerEntrypoint, meta);",
      "",
      ...(doClasses.length === 0
        ? []
        : [
            "// export class proxy stubs for the Durable Objects the Worker hosts",
            "const DurableObjectBridge = makeDurableObjectBridge(DurableObject, meta);",
            ...doClasses.map((id, i) =>
              exportClass(
                id,
                `DurableObjectBridge(${JSON.stringify(id)})`,
                `DurableObjectClass${i}`,
              ),
            ),
          ]),
      "",
    ].join("\n");
};

export const WorkerBundle = Shared.makeWorkerBundle<WorkerBundleOptions, AdditionalModuleRule>({
  // Loaded lazily so importing the provider never loads rolldown's native binding; only bundling a Worker does.
  loadCompatPlugins: () =>
    import("@alchemy.run/cloudflare-runtime/rolldown").then((module) => module.default),
  virtualEntry: (options) =>
    options.entry.kind === "effect"
      ? makeEffectVirtualEntry(options.entry.exports, options.stack)
      : undefined,
  moduleRules: (options, main) =>
    realGlobs(options.rules).pipe(Effect.map((rules) => toModuleRules(main, rules))),
  mapError: withRulesHint,
});

/** What the provider builds a Worker from. */
export interface BuildInput {
  readonly id: string;
  readonly main: string;
  readonly compatibility: { date: string; flags: string[] };
  readonly entry: WorkerBundleOptions["entry"];
  readonly stack: { name: string; stage: string };
  readonly extraOptions: WorkerBundleOptions["extraOptions"];
  readonly rules: readonly ModuleRule[] | undefined;
}

/**
 * Build the Worker. Diff and reconcile both ask for the same bundle, so it is cached under one key per run (`Artifacts.cached`),
 * and a deploy builds once.
 */
export const buildBundle = (input: BuildInput) =>
  Effect.gen(function* () {
    const bundler = yield* WorkerBundle;
    return yield* bundler.build(input);
  }).pipe(Artifacts.cached("build"));

/** Build the Worker and rebuild it on every change, as the events the rolldown watcher emits. */
export const watchBundle = (input: BuildInput) =>
  Effect.gen(function* () {
    const bundler = yield* WorkerBundle;
    return bundler.watch(input);
  });
