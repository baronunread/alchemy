/**
 * Building a pool's apps on the deploy machine: bundle every Worker, write
 * its `wrangler.jsonc`, put the compile kit where the compile runs (checked
 * against its pinned SHA-256), and compile each app into
 * `.alchemy/sproutd/<pool>/apps/<name>`. `Sproutd.Build` runs it before
 * `Sproutd.Install` switches the box to a new sproutd version, so a kit that
 * cannot be fetched or an app that does not compile leaves the box serving
 * the version it runs. `Sproutd.Apps` uses what it built, or builds it again
 * on a machine that has not (a different checkout, a cleaned `.alchemy`).
 *
 * @internal
 */
import { createHash } from "node:crypto";
import type { WorkerDescription } from "@alchemy.run/workerd";
import { dotAlchemyDirectory } from "alchemy/AlchemyContext";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import type { KitSource } from "../Apps.ts";
import type { AppToSync } from "./AppsSync.ts";
import type { BoxSsh } from "./BoxSsh.ts";
import { bundleWorker, writeBundle } from "./Bundle.ts";
import { compileOnBox, compileWorker } from "./Compile.ts";
import {
  AppsSyncFailed,
  ChecksumError,
  CompileFailed,
  KitHostUnsupported,
  MigrationFailed,
  WorkerFeatureRefused,
} from "./Errors.ts";
import { currentKitHost, ensureKit, kitReleaseUrl, pinnedKitChecksum } from "./Kit.ts";
import { collectD1Migrations, type D1Migration } from "./Migrations.ts";
import { toWrangler } from "./Wrangler.ts";

/** What a pool's apps are built from. */
export interface BuildInput {
  /** The pool's name: the folder under `.alchemy/sproutd` the apps are built in. */
  readonly pool: string;
  /** The sproutd release the apps are compiled for. */
  readonly version: string;
  readonly compile?: "local" | "box" | undefined;
  readonly kit?: KitSource | undefined;
  readonly workers: ReadonlyArray<WorkerDescription>;
}

/** Where a pool's apps are built on the deploy machine. */
export const rootOf = (pool: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    return path.resolve(yield* dotAlchemyDirectory, "sproutd", pool);
  });

/** A plain code-unit order: a hash fed by it never depends on the machine's locale. */
const byCodeUnit = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Bundle every Worker in name order; resolves to the apps and one hash of all
 * of them, the version and where they are compiled.
 */
export const buildAll = (
  input: BuildInput,
  stack: { readonly name: string; readonly stage: string },
) =>
  Effect.gen(function* () {
    const root = yield* rootOf(input.pool);
    const built: BuiltApp[] = [];
    for (const worker of [...input.workers].sort((a, b) => byCodeUnit(a.name, b.name))) {
      built.push(yield* buildApp(worker, { root, stack }));
    }
    const hash = yield* sha256(
      [
        input.version,
        input.compile ?? "local",
        ...built.map((app) => `${app.worker.name}=${app.hash}`),
      ].join("\n"),
    );
    return { root, built, hash };
  });

/** The file that records which build the compiled apps under `<root>/apps` are. */
const stampOf = (root: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    return path.join(root, "apps", ".build");
  });

/** The build the compiled apps on this machine are, or `undefined` when there are none. */
export const readStamp = (root: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    return yield* fs.readFileString(yield* stampOf(root)).pipe(
      Effect.map((text) => text.trim()),
      Effect.orElseSucceed(() => undefined),
    );
  });

/** Where each app is compiled, by name. */
export const appDirOf = (root: string, name: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    return path.join(root, "apps", name);
  });

/**
 * Put the kit where the compile runs, and compile every built app into
 * `<root>/apps/<name>`, one at a time (an Effect Worker's compile peaks at
 * about 2.2 GiB). The stamp is written last, so it names only a build whose
 * every app compiled.
 */
export const compileAll = (options: {
  readonly input: BuildInput;
  readonly root: string;
  readonly built: ReadonlyArray<BuiltApp>;
  readonly hash: string;
  /** A session to the box, for `compile: "box"`. */
  readonly ssh?: BoxSsh | undefined;
  readonly host: string;
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { input, root } = options;
    const stamp = yield* stampOf(root);
    yield* fs.remove(stamp, { force: true }).pipe(Effect.mapError(localFailure("clean")));
    const box = input.compile === "box";
    let kitDir: string | undefined;
    if (box) {
      if (options.ssh === undefined) {
        return yield* new KitHostUnsupported({
          host: options.host,
          supported: [],
          message: `compile: "box" compiles on the box, and no SSH session to it was opened.`,
        });
      }
      kitDir = yield* ensureKitOnBox(options.ssh, options.host, input.version, input.kit);
    } else {
      const host = currentKitHost();
      if (host === undefined) {
        return yield* new KitHostUnsupported({
          host: `${process.platform}-${process.arch}`,
          supported: ["linux-x64", "linux-arm64", "macos-arm64", "macos-x64"],
          message:
            `The compile kit does not run on ${process.platform}-${process.arch}. ` +
            `Set \`compile: "box"\` to compile on the server.`,
        });
      }
      kitDir = yield* ensureKit({
        version: input.version,
        host,
        cacheDir: path.resolve(yield* dotAlchemyDirectory, "sproutd", "kits"),
        source: input.kit?.source,
        checksum: input.kit?.checksum,
      });
    }
    for (const app of options.built) {
      const outDir = yield* appDirOf(root, app.worker.name);
      yield* fs
        .remove(outDir, { recursive: true, force: true })
        .pipe(Effect.mapError(localFailure("clean")));
      yield* box
        ? compileOnBox({
            name: app.worker.name,
            ssh: options.ssh!,
            wranglerPath: app.wranglerPath,
            outDir,
            kitDir,
          })
        : compileWorker({
            name: app.worker.name,
            kitDir: kitDir!,
            wranglerPath: app.wranglerPath,
            outDir,
            cacheDir: path.resolve(yield* dotAlchemyDirectory, "sproutd", "cache"),
            maxConcurrent: 1,
          });
      yield* copyAssets(app.worker, outDir).pipe(Effect.mapError(localFailure("assets")));
    }
    yield* fs
      .writeFileString(stamp, `${options.hash}\n`)
      .pipe(Effect.mapError(localFailure("stamp")));
  });

/** The apps to sync: each compiled app's folder and the secrets its wrangler file leaves out. */
export const appsToSync = (root: string, workers: ReadonlyArray<WorkerDescription>) =>
  Effect.gen(function* () {
    const apps: AppToSync[] = [];
    for (const worker of [...workers].sort((a, b) => byCodeUnit(a.name, b.name))) {
      const wrangler = yield* toWrangler(worker, { port: worker.port, mainPath: "./index.js" });
      apps.push({
        name: worker.name,
        dir: yield* appDirOf(root, worker.name),
        secrets: Object.fromEntries(
          wrangler.secretNames.flatMap((name) =>
            worker.secrets[name] === undefined ? [] : [[name, worker.secrets[name]!] as const],
          ),
        ),
      });
    }
    return apps;
  });

/** One app built on the deploy machine, before it is compiled. */
export interface BuiltApp {
  readonly worker: WorkerDescription;
  /** The folder holding the bundle and its `wrangler.jsonc`. */
  readonly sourceDir: string;
  readonly wranglerPath: string;
  /** A hash of everything the app is built from. */
  readonly hash: string;
  /** The secrets the app's wrangler file leaves out, by binding name. */
  readonly secrets: Readonly<Record<string, Redacted.Redacted<string>>>;
}

export const sha256 = (text: string) => Effect.sync(() => createHash("sha256").update(text).digest("hex"));

/** A D1 migrations folder's `.sql` files, in name order. */
const readMigrationDir = (fs: FileSystem.FileSystem, path: Path.Path) => (dir: string) =>
  Effect.gen(function* () {
    const names = (yield* fs.readDirectory(dir)).filter((name) => name.endsWith(".sql")).sort();
    const migrations: D1Migration[] = [];
    for (const name of names) {
      migrations.push({ id: name, sql: yield* fs.readFileString(path.join(dir, name)) });
    }
    return migrations as ReadonlyArray<D1Migration>;
  }).pipe(
    Effect.mapError(
      (cause) =>
        new MigrationFailed({
          binding: dir,
          migration: "*",
          message: `reading the migrations in ${dir} failed: ${cause.message}`,
        }),
    ),
  );

/** Every file under `dir`, relative to it, sorted, with its content's hash. */
const hashTree = (dir: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const lines: string[] = [];
    const pending = [""];
    while (pending.length > 0) {
      const relative = pending.pop()!;
      for (const entry of yield* fs.readDirectoryEntries(path.join(dir, relative))) {
        const child = relative === "" ? entry.name : `${relative}/${entry.name}`;
        if (entry.type === "Directory") pending.push(child);
        else {
          const bytes = yield* fs.readFile(path.join(dir, child));
          lines.push(`${child}\0${createHash("sha256").update(bytes).digest("hex")}`);
        }
      }
    }
    return lines.sort().join("\n");
  });

/**
 * Bundle one Worker and write its `wrangler.jsonc` beside the bundle, in
 * `<root>/src/<name>`. Refuses what sproutd cannot run before anything
 * reaches the box.
 */
export const buildApp = (
  worker: WorkerDescription,
  options: { readonly root: string; readonly stack: { name: string; stage: string } },
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    if (worker.main === undefined) {
      return yield* new WorkerFeatureRefused({
        worker: worker.id,
        feature: "assets-only",
        message:
          `Worker '${worker.id}' only serves assets. A sproutd app is a compiled module: ` +
          `give the Worker a \`main\` that serves them.`,
      });
    }
    const migrations = yield* collectD1Migrations(worker, readMigrationDir(fs, path));
    const bundle = (yield* bundleWorker(worker, options.stack, migrations))!;
    const sourceDir = path.join(options.root, "src", worker.name);
    yield* fs.remove(sourceDir, { recursive: true, force: true });
    const written = yield* writeBundle(bundle, sourceDir);
    const wrangler = yield* toWrangler(worker, { port: worker.port, mainPath: `./${written[0]}` });
    const text = `${JSON.stringify(wrangler.config, null, 2)}\n`;
    const wranglerPath = path.join(sourceDir, "wrangler.jsonc");
    yield* fs.writeFileString(wranglerPath, text);
    const secrets = Object.fromEntries(
      wrangler.secretNames.flatMap((name) =>
        worker.secrets[name] === undefined ? [] : [[name, worker.secrets[name]!] as const],
      ),
    );
    // A secret's value is part of the hash, so a new value redeploys; only its hash is kept.
    const secretHash = yield* sha256(
      Object.keys(secrets)
        .sort()
        .map((name) => `${name}=${Redacted.value(secrets[name]!)}`)
        .join("\n"),
    );
    const assets =
      worker.assets === undefined ? "" : yield* hashTree(path.resolve(worker.assets.directory));
    const hash = yield* sha256([bundle.hash, text, secretHash, assets].join("\n"));
    return { worker, sourceDir, wranglerPath, hash, secrets } satisfies BuiltApp;
  });

/** Copy a Worker's assets folder into its compiled app, beside the wrangler file. */
export const copyAssets = (worker: WorkerDescription, appDir: string) =>
  Effect.gen(function* () {
    if (worker.assets === undefined) return;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const target = path.join(appDir, "assets");
    yield* fs.remove(target, { recursive: true, force: true });
    yield* fs.copy(path.resolve(worker.assets.directory), target);
  });

/** A file the pool could not read or write on the deploy machine, as the step that failed. */
export const localFailure = (step: string) => (cause: { readonly message: string }) =>
  new AppsSyncFailed({ host: "localhost", step, message: `${step} failed: ${cause.message}` });

/** Put the release's kit on the box under the SSH user's cache, and resolve to its folder. */
export const ensureKitOnBox = (ssh: BoxSsh, host: string, version: string, kit: KitSource | undefined) =>
  Effect.gen(function* () {
    const url = kit?.source ?? kitReleaseUrl(version);
    const checksum = (
      kit?.checksum ?? pinnedKitChecksum(version)
    )?.toLowerCase();
    if (checksum === undefined) {
      return yield* new ChecksumError({
        artifact: "kit",
        version,
        message:
          `No SHA-256 is pinned for the ${version} compile kit. Pass \`kit.checksum\` ` +
          `before the box downloads ${url}.`,
      });
    }
    if (!/^https?:\/\//.test(url)) {
      return yield* new KitHostUnsupported({
        host,
        supported: [],
        message: `compile: "box" downloads the kit on the box, so \`kit.source\` must be a URL, not '${url}'.`,
      });
    }
    const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;
    const dir = `$HOME/.cache/sproutd/kit-${version}`;
    const script = [
      "set -eu",
      `dir=${dir}`,
      'if [ -f "$dir/manifest.json" ]; then echo "kit=$dir"; exit 0; fi',
      "command -v bun >/dev/null 2>&1 || { echo 'compile: \"box\" runs the kit with bun, which is not on the PATH of the SSH user' >&2; exit 3; }",
      'tmp=$(mktemp -d "$HOME/.cache/sproutd-kit.XXXXXX" 2>/dev/null || { mkdir -p "$HOME/.cache"; mktemp -d "$HOME/.cache/sproutd-kit.XXXXXX"; })',
      "trap 'rm -rf \"$tmp\"' EXIT",
      `curl -fsSL -o "$tmp/kit.tar.gz" ${quote(url)}`,
      `echo ${quote(`${checksum}  `)}"$tmp/kit.tar.gz" | sha256sum -c - >/dev/null || { echo "the kit at ${url.replaceAll('"', "")} is not the pinned one" >&2; exit 4; }`,
      'mkdir -p "$tmp/x" && tar -xzf "$tmp/kit.tar.gz" -C "$tmp/x"',
      // The kit holds other manifests (its generation's): the kit's own is the one beside `compile`.
      'entry="$(find "$tmp/x" -maxdepth 2 -type f -name compile | head -n 1)"',
      'root="$(dirname "${entry:-$tmp/x/none}")"',
      '[ -f "$root/compile" ] && [ -f "$root/manifest.json" ] || { echo "the kit holds no compile entry beside its manifest" >&2; exit 5; }',
      'mkdir -p "$(dirname "$dir")" && rm -rf "$dir" && mv "$root" "$dir"',
      'echo "kit=$dir"',
    ].join("\n");
    const result = yield* ssh.exec(script).pipe(
      Effect.mapError(
        (error) =>
          new CompileFailed({
            worker: "*",
            exitCode: error.code ?? -1,
            stderr: error.stderr ?? error.message,
            message: `putting the ${version} compile kit on '${host}' failed: ${(error.stderr ?? error.message).trim()}`,
          }),
      ),
    );
    const line = result.stdout.split("\n").find((each) => each.startsWith("kit="));
    if (line === undefined) {
      return yield* new CompileFailed({
        worker: "*",
        exitCode: 0,
        stderr: result.stderr,
        message: `putting the ${version} compile kit on '${host}' printed no kit folder.`,
      });
    }
    return line.slice("kit=".length).trim();
  });

