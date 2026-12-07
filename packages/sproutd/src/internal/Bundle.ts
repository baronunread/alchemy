/**
 * Bundles a Worker the way the workerd pool does, so the same `Workerd.Worker`
 * runs on sproutd unchanged: the user's module behind a generated entry that
 * exports the bridges and one class per Durable Object, built with Alchemy's
 * own Workers bundler.
 *
 * The generated entry (`virtualEntry`) and the bundler setup are adapted
 * from `packages/workerd/src/internal/PoolHost.ts` of the upstream repository
 * at commit 1e170dfd (main, 2026-12-07): `virtualEntry`, `exportClass` and the
 * `WorkerBundle` made from `makeWorkerBundle`. That module is `@internal`, and
 * a package may not import another package's `internal/`, so the code is copied.
 * Two things differ from the original:
 * - Workflows are left out: sproutd has no engine for them, and the pool
 *   refuses them before it bundles.
 * - A Worker's D1 migrations are supplied to its entrypoint, through
 *   `withD1Migrations`, beside its Durable Object SQL migrations.
 *
 * If `@alchemy.run/workerd` exports a pool kit, this file is replaced by it.
 *
 * @internal
 */
import type { WorkerDescription } from "@alchemy.run/workerd";
import type * as Bundle from "alchemy/Bundle/Bundle";
import * as Shared from "alchemy/Workers/Workerd/Bundle";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type { D1Migrations } from "./Migrations.ts";

const exportClass = (name: string, base: string, local: string) =>
  /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name)
    ? `export class ${name} extends ${base} {}`
    : `const ${local} = class extends ${base} {};\nexport { ${local} as ${JSON.stringify(name)} };`;

/**
 * The entry the pool generates for an Effect Worker: its bridges, over the
 * user's module. `d1Migrations` are the migrations of the Worker's D1
 * databases, by binding name, applied once before the first request.
 */
export const virtualEntry =
  (
    worker: WorkerDescription,
    stack: { readonly name: string; readonly stage: string },
    d1Migrations?: D1Migrations,
  ) =>
  (importPath: string) => {
    const sqlMigrations = Object.keys(worker.sqlMigrations ?? {}).length > 0;
    const d1 = d1Migrations !== undefined && Object.keys(d1Migrations).length > 0;
    const classes =
      worker.durableObjects.length === 0
        ? []
        : [
            "const DurableObjectBridge = makeDurableObjectBridge(DurableObject, meta);",
            ...worker.durableObjects.map((object, i) =>
              exportClass(
                object.className,
                `DurableObjectBridge(${JSON.stringify(object.className)})`,
                `DurableObjectClass${i}`,
              ),
            ),
          ];
    const withSql = sqlMigrations
      ? `withSqlMigrations(entrypoint, ${JSON.stringify(worker.sqlMigrations)})`
      : "entrypoint";
    const wrapped = d1 ? `withD1Migrations(${withSql}, ${JSON.stringify(d1Migrations)})` : withSql;
    return [
      `import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";`,
      `import { makeDurableObjectBridge, makeWorkerBridge${sqlMigrations ? ", withSqlMigrations" : ""} } from "@alchemy.run/workerd/Bridge";`,
      ...(d1 ? [`import { withD1Migrations } from "@alchemy.run/sproutd/Bridge";`] : []),
      `import entrypoint from ${JSON.stringify(importPath)};`,
      "",
      "const meta = {",
      `  entrypoint: ${wrapped},`,
      `  stack: { name: ${JSON.stringify(stack.name)}, stage: ${JSON.stringify(stack.stage)} },`,
      "};",
      "",
      "export default makeWorkerBridge(WorkerEntrypoint, meta);",
      "",
      ...classes,
      "",
    ].join("\n");
  };

/** What a Worker's bundle is built from. */
export interface SproutdBundleOptions extends Shared.WorkerBundleOptions {
  /** The Worker, as its pool was handed it. */
  readonly worker: WorkerDescription;
  /** The Worker's D1 migrations, by binding name, to apply on first use. */
  readonly d1Migrations?: D1Migrations | undefined;
}

/** The bundler of the pool's Workers: Alchemy's Workers bundler with sproutd's generated entry. */
export const SproutdBundle = Shared.makeWorkerBundle<SproutdBundleOptions>({
  // Loaded lazily, so importing the pool never loads rolldown's native binding.
  loadCompatPlugins: () =>
    import("@alchemy.run/cloudflare-runtime/rolldown").then((module) => module.default),
  virtualEntry: (options) =>
    options.worker.external
      ? undefined
      : virtualEntry(options.worker, options.stack, options.d1Migrations),
});

/**
 * Bundle one Worker: its modules and a content hash. Resolves to `undefined`
 * for a Worker that only serves assets, which has no `main` to bundle.
 */
export const bundleWorker = Effect.fn(function* (
  worker: WorkerDescription,
  stack: { readonly name: string; readonly stage: string },
  d1Migrations?: D1Migrations,
) {
  if (worker.main === undefined) return undefined;
  const bundler = yield* SproutdBundle;
  return yield* bundler.build({
    id: worker.id,
    main: worker.main,
    compatibility: worker.compatibility,
    entry: { kind: worker.external ? "external" : "effect" },
    stack: { name: stack.name, stage: stack.stage },
    extraOptions: worker.build,
    worker,
    d1Migrations,
  });
});

/**
 * Write a bundle's files into `dir`, creating it, and resolve to the
 * path of each file written, relative to `dir`.
 */
export const writeBundle = Effect.fn(function* (output: Bundle.BundleOutput, dir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(dir, { recursive: true });
  const written: string[] = [];
  for (const file of output.files) {
    const target = path.join(dir, file.path);
    yield* fs.makeDirectory(path.dirname(target), { recursive: true });
    yield* typeof file.content === "string"
      ? fs.writeFileString(target, file.content)
      : fs.writeFile(target, file.content);
    written.push(file.path);
  }
  return written;
});
