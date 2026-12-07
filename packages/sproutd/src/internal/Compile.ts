import { createHash } from "node:crypto";
import * as os from "node:os";
/**
 * Compile one Worker's bundle to `module.so` with the kit, on the deploy
 * machine or, with `compile: "box"`, on the server, behind a cache keyed by
 * the bundle, the wrangler file and the kit's manifest.
 *
 * The kit's interface is `compile --wrangler <file> --out <dir> [--cache <dir>]`:
 * exit 0 writes the three files, exit 2 is a refusal with one JSON object per
 * line on stderr, and any other exit is a crash (plan 3).
 *
 * @internal
 */
import type { SshClient, SshServices } from "@alchemy.run/hetzner";
import { SshError } from "@alchemy.run/hetzner";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type { PlatformError } from "effect/PlatformError";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Result from "effect/Result";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { CompileFailed, CompileRefused } from "./Errors.ts";

/** One compiled app: a directory holding `module.so`, `wrangler.jsonc` and `build.json`. */
export interface CompiledApp {
  /** The directory the three files are in. */
  readonly dir: string;
  /** The compile was answered from the cache. */
  readonly cached: boolean;
}

/** The three files a compile writes. */
const APP_FILES = ["module.so", "wrangler.jsonc", "build.json"] as const;

/** The stderr lines a crash keeps. */
const STDERR_LINES = 50;

/**
 * How many compiles may run at once on a machine with `freeMemoryBytes` free:
 * one per 1.5 GiB, at least one. A compile peaks at about 1.2 GiB (measured;
 * plan 2.3), so the cap leaves a little room beside each of them.
 */
export const compileConcurrency = (freeMemoryBytes: number): number =>
  Math.max(1, Math.floor(freeMemoryBytes / 1024 ** 3 / 1.5));

/** The machine's free memory, a process fact `Config` cannot express. */
const freeMemoryBytes = (): Effect.Effect<number> => Effect.sync(() => os.freemem());

/**
 * One limiter per permit count, shared by every compile of this process, so
 * two Workers deployed in one program queue behind the same cap.
 */
const limiters = new Map<number, Semaphore.Semaphore>();
const limiterFor = (permits: number): Semaphore.Semaphore => {
  const existing = limiters.get(permits);
  if (existing !== undefined) return existing;
  const created = Semaphore.makeUnsafe(permits);
  limiters.set(permits, created);
  return created;
};

const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

/** Whether a file exists; a path the process may not read is treated as absent. */
const exists = (fs: FileSystem.FileSystem, file: string): Effect.Effect<boolean> =>
  fs.exists(file).pipe(Effect.catchTag("PlatformError", () => Effect.succeed(false)));

/** A failure the compile did not report itself: a file it needed could not be read or written. */
const fileFailed =
  (worker: string, step: string) =>
  (cause: { readonly message: string }): CompileFailed =>
    new CompileFailed({
      worker,
      exitCode: -1,
      stderr: cause.message,
      message: `${step} failed: ${cause.message}`,
    });

/** Everything under `dir`, as paths relative to it, sorted. */
const listFiles = (
  dir: string,
): Effect.Effect<Array<string>, PlatformError, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const files: Array<string> = [];
    const pending: Array<string> = [""];
    while (pending.length > 0) {
      const relative = pending.pop()!;
      const entries = yield* fs.readDirectoryEntries(path.join(dir, relative));
      for (const entry of entries) {
        const child = relative.length === 0 ? entry.name : `${relative}/${entry.name}`;
        if (entry.type === "Directory") pending.push(child);
        else files.push(child);
      }
    }
    files.sort();
    return files;
  });

/** Whether `dir` holds all three files a compile writes. */
const hasApp = (dir: string): Effect.Effect<boolean, never, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    for (const file of APP_FILES) {
      if (!(yield* exists(fs, path.join(dir, file)))) return false;
    }
    return true;
  });

/** Copy the three files of a compiled app into `to`, creating it. */
const copyApp = (
  from: string,
  to: string,
  worker: string,
): Effect.Effect<void, CompileFailed, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fs
      .makeDirectory(to, { recursive: true })
      .pipe(Effect.mapError(fileFailed(worker, `creating ${to}`)));
    for (const file of APP_FILES) {
      yield* fs
        .copyFile(path.join(from, file), path.join(to, file))
        .pipe(Effect.mapError(fileFailed(worker, `copying ${file} into ${to}`)));
    }
  });

/**
 * The cache key of one compile: the SHA-256 of the kit's manifest, the
 * wrangler file and every bundle file beside it. `skip` holds directories
 * whose contents must not count (the output directory and the cache, when they
 * live inside the bundle).
 */
const inputKey = (options: {
  readonly worker: string;
  readonly kitDir: string;
  readonly wranglerPath: string;
  readonly skip: ReadonlyArray<string>;
}): Effect.Effect<string, CompileFailed, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = path.dirname(options.wranglerPath);
    const manifestPath = path.join(options.kitDir, "manifest.json");
    const manifest = (yield* exists(fs, manifestPath))
      ? yield* fs
          .readFile(manifestPath)
          .pipe(Effect.mapError(fileFailed(options.worker, "reading the kit's manifest.json")))
      : new Uint8Array(0);
    const wrangler = yield* fs
      .readFile(options.wranglerPath)
      .pipe(Effect.mapError(fileFailed(options.worker, `reading ${options.wranglerPath}`)));
    const lines: Array<string> = [`kit ${sha256(manifest)}`, `wrangler ${sha256(wrangler)}`];
    for (const relative of yield* listFiles(dir).pipe(
      Effect.mapError(fileFailed(options.worker, `listing the bundle in ${dir}`)),
    )) {
      const absolute = path.join(dir, relative);
      const skipped = options.skip.some(
        (skip) => absolute === skip || absolute.startsWith(`${skip}/`),
      );
      if (skipped) continue;
      const bytes = yield* fs
        .readFile(absolute)
        .pipe(Effect.mapError(fileFailed(options.worker, `reading ${relative}`)));
      lines.push(`file ${relative} ${sha256(bytes)}`);
    }
    return sha256(new TextEncoder().encode(lines.join("\n")));
  });

/** What one kit run wrote and how it ended. */
interface CompileRun {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * Run the kit's entry with bun: `<kitDir>/compile --wrangler <file> --out <dir>
 * --cache <dir>`. Bun must be on `PATH`, as the kit's own docs require.
 */
const runCompile = (options: {
  readonly worker: string;
  readonly kitDir: string;
  readonly wranglerPath: string;
  readonly outDir: string;
  readonly cacheDir: string;
}): Effect.Effect<CompileRun, CompileFailed, ChildProcessSpawner.ChildProcessSpawner> =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const result = yield* ChildProcess.make(
        "bun",
        [
          `${options.kitDir}/compile`,
          "--wrangler",
          options.wranglerPath,
          "--out",
          options.outDir,
          "--cache",
          options.cacheDir,
        ],
        { stdin: "ignore", stdout: "pipe", stderr: "pipe", detached: false },
      ).pipe(
        (command) => spawner.spawn(command),
        Effect.flatMap((child) =>
          Effect.all(
            {
              exitCode: child.exitCode,
              stdout: child.stdout.pipe(Stream.decodeText, Stream.mkString),
              stderr: child.stderr.pipe(Stream.decodeText, Stream.mkString),
            },
            { concurrency: "unbounded" },
          ),
        ),
        Effect.mapError(
          (cause) =>
            new CompileFailed({
              worker: options.worker,
              exitCode: -1,
              stderr: String(cause),
              message: `could not run the compile kit's entry with bun: ${String(cause)}`,
            }),
        ),
      );
      return {
        exitCode: Number(result.exitCode),
        stdout: result.stdout,
        stderr: result.stderr,
      };
    }),
  );

/** The last `count` lines of `text`, keeping the line breaks and no trailing blank line. */
const lastLines = (text: string, count: number): string => {
  const lines = text.replace(/\n+$/, "").split("\n");
  return lines.slice(Math.max(0, lines.length - count)).join("\n");
};

/**
 * The refusal reasons of an exit-2 run: one JSON object per line, with
 * `reason` and `field`. A line that is not JSON is kept as it is, so nothing
 * the kit said is lost.
 */
export const parseRefusals = (stderr: string): Array<string> => {
  const reasons: Array<string> = [];
  for (const line of stderr.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      reasons.push(trimmed);
      continue;
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      reasons.push(trimmed);
      continue;
    }
    const reason = (parsed as { reason?: unknown }).reason;
    const field = (parsed as { field?: unknown }).field;
    if (typeof reason !== "string") {
      reasons.push(trimmed);
      continue;
    }
    reasons.push(typeof field === "string" && field.length > 0 ? `${field}: ${reason}` : reason);
  }
  return reasons;
};

/**
 * Compile the Worker `name` on this machine: `<kitDir>/compile --wrangler <file> --out <dir>`.
 * Exit 2 is a refusal with reasons, any other non-zero exit is a crash.
 *
 * The cache is keyed by the bundle, the wrangler file and the kit's manifest,
 * so an unchanged Worker costs no second compile; a hit copies the three files
 * into `outDir` without running the kit. At most `maxConcurrent` compiles (by
 * default {@link compileConcurrency} of the machine's free memory) run at once.
 */
export const compileWorker = (options: {
  readonly name: string;
  readonly kitDir: string;
  readonly wranglerPath: string;
  readonly outDir: string;
  readonly cacheDir: string;
  /** Overrides the memory-derived cap; tests and small machines use it. */
  readonly maxConcurrent?: number | undefined;
}): Effect.Effect<
  CompiledApp,
  CompileRefused | CompileFailed,
  FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const worker = options.name;
    const key = yield* inputKey({
      worker,
      kitDir: options.kitDir,
      wranglerPath: options.wranglerPath,
      skip: [options.outDir, options.cacheDir],
    });
    const cachedDir = path.join(options.cacheDir, "compiled", key);
    if (yield* hasApp(cachedDir)) {
      yield* copyApp(cachedDir, options.outDir, worker);
      return { dir: options.outDir, cached: true };
    }
    // A partial entry (a crash between the files) is not a cache hit.
    yield* fs.remove(cachedDir, { recursive: true, force: true }).pipe(Effect.ignore);

    const work = path.join(options.cacheDir, "work", key);
    yield* fs.remove(work, { recursive: true, force: true }).pipe(Effect.ignore);
    const out = path.join(work, "out");
    // The kit creates `--out` itself; only its parent is ours.
    yield* fs
      .makeDirectory(work, { recursive: true })
      .pipe(Effect.mapError(fileFailed(worker, `creating ${work}`)));

    const permits = options.maxConcurrent ?? compileConcurrency(yield* freeMemoryBytes());
    const run = yield* limiterFor(Math.max(1, permits)).withPermits(1)(
      runCompile({
        worker,
        kitDir: options.kitDir,
        wranglerPath: options.wranglerPath,
        outDir: out,
        cacheDir: path.join(options.cacheDir, "kit"),
      }),
    );

    if (run.exitCode === 2) {
      const reasons = parseRefusals(run.stderr);
      return yield* new CompileRefused({
        worker,
        reasons,
        message: `the compile kit refused ${worker}: ${reasons.length > 0 ? reasons.join("; ") : "no reason was given"}`,
      });
    }
    if (run.exitCode !== 0) {
      const stderr = lastLines(run.stderr, STDERR_LINES);
      return yield* new CompileFailed({
        worker,
        exitCode: run.exitCode,
        stderr,
        message: `the compile kit crashed on ${worker} (exit ${run.exitCode}): ${lastLines(run.stderr.trim(), 1).trim() || "no stderr"}`,
      });
    }
    for (const file of APP_FILES) {
      if (!(yield* exists(fs, path.join(out, file)))) {
        return yield* new CompileFailed({
          worker,
          exitCode: 0,
          stderr: run.stderr,
          message: `the compile kit exited 0 without writing ${file} into ${out}.`,
        });
      }
    }

    const published = yield* Effect.result(
      fs
        .makeDirectory(path.join(options.cacheDir, "compiled"), { recursive: true })
        .pipe(Effect.flatMap(() => fs.rename(out, cachedDir))),
    );
    const from = Result.isSuccess(published) ? cachedDir : out;
    yield* copyApp(from, options.outDir, worker);
    yield* fs.remove(work, { recursive: true, force: true }).pipe(Effect.ignore);
    return { dir: options.outDir, cached: false };
  });

/** A shell word: single quotes, with the quotes inside escaped. */
const quote = (value: string): string => `'${value.split("'").join(`'\\''`)}'`;

/**
 * The same compile on the server, through `ssh` (`compile: "box"`): upload the
 * wrangler file and its bundle, run the kit there, download the three files.
 *
 * `kitDir` is where the server has the kit (`/opt/sproutd/current/kit` by
 * default, beside the installed release). No cache: a box deploy is the escape
 * hatch, not the loop.
 */
export const compileOnBox = (options: {
  readonly name: string;
  readonly ssh: SshClient;
  readonly wranglerPath: string;
  readonly outDir: string;
  readonly kitDir?: string | undefined;
}): Effect.Effect<CompiledApp, CompileRefused | CompileFailed, SshServices> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const worker = options.name;
    const kitDir = options.kitDir ?? "/opt/sproutd/current/kit";
    const random = [...crypto.getRandomValues(new Uint8Array(6))]
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("");
    const base = `/tmp/sproutd-compile-${random}`;
    const app = `${base}/app`;
    const remoteOut = `${base}/out`;
    const remoteWrangler = `${app}/${path.basename(options.wranglerPath)}`;
    const dir = path.dirname(options.wranglerPath);
    const files = yield* listFiles(dir).pipe(
      Effect.mapError(fileFailed(worker, `listing the bundle in ${dir}`)),
    );

    yield* options.ssh
      .exec(`mkdir -p ${quote(app)} ${quote(`${base}/cache`)}`)
      .pipe(Effect.mapError(sshFailed(worker, "uploading the bundle")));
    for (const relative of files) {
      const remote = `${app}/${relative}`;
      const slash = remote.lastIndexOf("/");
      if (slash > app.length) {
        yield* options.ssh
          .exec(`mkdir -p ${quote(remote.slice(0, slash))}`)
          .pipe(Effect.mapError(sshFailed(worker, "uploading the bundle")));
      }
      yield* options.ssh
        .scp(path.join(dir, relative), remote)
        .pipe(Effect.mapError(sshFailed(worker, `uploading ${relative}`)));
    }

    const command = [
      `bun ${quote(`${kitDir}/compile`)}`,
      `--wrangler ${quote(remoteWrangler)}`,
      `--out ${quote(remoteOut)}`,
      `--cache ${quote(`${base}/cache`)}`,
    ].join(" ");
    const result = yield* Effect.result(options.ssh.exec(command));
    const code = Result.isSuccess(result) ? result.success.code : (result.failure.code ?? -1);
    const stderr = Result.isSuccess(result)
      ? result.success.stderr
      : (result.failure.stderr ?? result.failure.message);
    if (code === 2) {
      const reasons = parseRefusals(stderr);
      return yield* new CompileRefused({
        worker,
        reasons,
        message: `the compile kit refused ${worker} on the server: ${
          reasons.length > 0 ? reasons.join("; ") : "no reason was given"
        }`,
      });
    }
    if (code !== 0) {
      return yield* new CompileFailed({
        worker,
        exitCode: code,
        stderr: lastLines(stderr, STDERR_LINES),
        message: `the compile kit crashed on the server (exit ${code}): ${
          lastLines(stderr.trim(), 1).trim() || "no stderr"
        }`,
      });
    }

    yield* fs
      .makeDirectory(options.outDir, { recursive: true })
      .pipe(Effect.mapError(fileFailed(worker, `creating ${options.outDir}`)));
    for (const file of APP_FILES) {
      const downloaded = yield* options.ssh
        .exec(`base64 ${quote(`${remoteOut}/${file}`)} | tr -d '\\n'`)
        .pipe(Effect.mapError(sshFailed(worker, `downloading ${file}`)));
      const bytes = yield* Effect.sync(
        () => new Uint8Array(Buffer.from(downloaded.stdout.trim(), "base64")),
      );
      yield* fs
        .writeFile(path.join(options.outDir, file), bytes)
        .pipe(Effect.mapError(fileFailed(worker, `writing ${file}`)));
    }
    yield* options.ssh.exec(`rm -rf ${quote(base)}`).pipe(Effect.ignore);
    return { dir: options.outDir, cached: false };
  });

/** An SSH failure during a box compile, as a compile that could not finish. */
const sshFailed =
  (worker: string, step: string) =>
  (cause: SshError): CompileFailed =>
    new CompileFailed({
      worker,
      exitCode: cause.code ?? -1,
      stderr: cause.stderr ?? cause.message,
      message: `${step} on the server failed: ${cause.message}`,
    });
