/**
 * The compile kit: one tarball per sproutd release, `sproutd-kit-<version>.tar.gz`,
 * that holds everything needed to compile a Worker to a native module without a
 * sproutd checkout (plan 3, "the kit contract"). This module downloads it,
 * checks its hash and unpacks it into a cache.
 *
 * One tarball serves every host: Zig is fetched per host by the kit itself on
 * first use, so nothing else in it is host-specific.
 *
 * @internal
 */
import { createHash } from "node:crypto";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import { ChecksumError, KitHostUnsupported } from "./Errors.ts";

/** The hosts the kit can run on. */
export type KitHost = "linux-x64" | "linux-arm64" | "macos-arm64" | "macos-x64";

/**
 * The SHA-256 of each released kit, by version, pinned in source. An unknown
 * version is an error, never a skip. Empty until the first release.
 */
export const KIT_CHECKSUMS: Readonly<Record<string, string>> = {};

/** The kit checksum pinned for `version`, own entries only (`"constructor"` is not a version). */
export const pinnedKitChecksum = (version: string): string | undefined =>
  Object.hasOwn(KIT_CHECKSUMS, version) ? KIT_CHECKSUMS[version] : undefined;

/** The kit's `manifest.json`: what this module reads of it, and what a compile cache is keyed by. */
export interface KitManifest {
  /** The release's date version, e.g. `2026.12.22`. */
  readonly version: string;
  /** The frozen generation's ABI digest: a module compiled by this kit loads on a daemon with it and no other. */
  readonly abi?: string | undefined;
  /** The generation's four digests, from the release's `inputs/expected.json`. */
  readonly generationDigests?: Readonly<Record<string, string>> | undefined;
  /** The lane the kit's entry runs in, e.g. `bun>=1.3`. */
  readonly runtime?: string | undefined;
  /** The hosts the kit runs on: `linux-x64`, `linux-arm64`, `macos-arm64`, `macos-x64`. */
  readonly hostTargets: ReadonlyArray<string>;
  /** The SHA-256 of every file in the kit, relative to its root. */
  readonly files?: Readonly<Record<string, string>> | undefined;
}

/** The name of a release asset: `sproutd-kit-<version>.tar.gz`. */
export const kitAssetName = (version: string): string => `sproutd-kit-${version}.tar.gz`;

/** Where a release's kit is published: `https://github.com/sproutboat/sproutd/releases/download/v<version>/…`. */
export const kitReleaseUrl = (version: string): string =>
  `https://github.com/sproutboat/sproutd/releases/download/v${version}/${kitAssetName(version)}`;

/**
 * The kit's host name for a platform and an architecture as `process.platform`
 * and `process.arch` report them, or `undefined` for a host no kit runs on
 * (Windows, a 32-bit machine). A process fact, not configuration.
 */
export const kitHost = (platform: string, arch: string): KitHost | undefined => {
  const os = platform === "darwin" ? "macos" : platform;
  if (os !== "linux" && os !== "macos") return undefined;
  const cpu = arch === "x64" || arch === "amd64" ? "x64" : arch === "arm64" ? "arm64" : undefined;
  if (cpu === undefined) return undefined;
  return `${os}-${cpu}` as KitHost;
};

/** The host this process runs on, or `undefined` when no kit runs on it. */
export const currentKitHost = (): KitHost | undefined => kitHost(process.platform, process.arch);

const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

/** Whether a file exists; a path the process may not read is treated as absent. */
const exists = (fs: FileSystem.FileSystem, file: string): Effect.Effect<boolean> =>
  fs.exists(file).pipe(Effect.catchTag("PlatformError", () => Effect.succeed(false)));

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isKitManifest = (value: unknown): value is KitManifest =>
  isRecord(value) &&
  typeof value.version === "string" &&
  Array.isArray(value.hostTargets) &&
  value.hostTargets.every((host) => typeof host === "string");

/** A kit that is not the one expected: unreadable, another version, or a failed download or unpack. */
const badKit = (version: string, message: string) =>
  new ChecksumError({ artifact: "kit", version, message });

/** A file-system failure while preparing the kit, as the integrity error a kit failure is. */
const fsError =
  (version: string, step: string) =>
  (cause: { readonly message: string }): ChecksumError =>
    badKit(version, `${step}: ${cause.message}`);

/**
 * Check that `host` is one the manifest lists. `compile: "box"` compiles on the
 * server instead, which is what the refusal suggests.
 */
const checkHost = (manifest: KitManifest, host: string, version: string) =>
  manifest.hostTargets.includes(host)
    ? Effect.void
    : Effect.fail(
        new KitHostUnsupported({
          host,
          supported: manifest.hostTargets,
          message: `the sproutd ${version} compile kit does not run on ${host}: it supports ${manifest.hostTargets.join(", ")}. Set compile: "box" to compile on the server instead, or deploy from a supported host.`,
        }),
      );

/**
 * Read and check a kit directory's `manifest.json`: it must parse, name the
 * version that was asked for, and list its hosts. An unreadable or unexpected
 * kit is a `ChecksumError`: the artifact is not the one expected.
 */
const readKitManifest = (
  dir: string,
  version: string,
): Effect.Effect<KitManifest, ChecksumError, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const file = path.join(dir, "manifest.json");
    if (!(yield* exists(fs, file))) {
      return yield* badKit(version, `the compile kit has no manifest.json (looked in ${dir}).`);
    }
    const text = yield* fs
      .readFileString(file)
      .pipe(Effect.mapError(fsError(version, "reading the kit's manifest.json failed")));
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (cause) {
      return yield* badKit(
        version,
        `the compile kit's manifest.json does not parse: ${String(cause)}`,
      );
    }
    if (!isKitManifest(parsed)) {
      return yield* badKit(
        version,
        "the compile kit's manifest.json does not name a version and its host targets.",
      );
    }
    if (parsed.version !== version) {
      return yield* badKit(
        version,
        `the compile kit's manifest.json is for version ${parsed.version}, not ${version}.`,
      );
    }
    return parsed;
  });

/** The directory a kit was unpacked into: the root itself, or its one top-level directory. */
const kitRootOf = (
  dir: string,
  version: string,
): Effect.Effect<string | undefined, ChecksumError, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const isRoot = (candidate: string) =>
      Effect.all([
        exists(fs, path.join(candidate, "manifest.json")),
        exists(fs, path.join(candidate, "compile")),
      ]).pipe(Effect.map(([manifest, entry]) => manifest && entry));
    if (yield* isRoot(dir)) return dir;
    const entries = yield* fs
      .readDirectoryEntries(dir)
      .pipe(Effect.mapError(fsError(version, `listing the unpacked kit failed`)));
    for (const entry of entries) {
      if (entry.type !== "Directory") continue;
      const candidate = path.join(dir, entry.name);
      if (yield* isRoot(candidate)) return candidate;
    }
    return undefined;
  });

/** Run `tar -xzf <archive> -C <dir>`, which both hosts the kit runs on have. */
const extract = (
  archive: string,
  dir: string,
  version: string,
): Effect.Effect<void, ChecksumError, ChildProcessSpawner.ChildProcessSpawner> =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const result = yield* ChildProcess.make("tar", ["-xzf", archive, "-C", dir], {
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        detached: false,
      }).pipe(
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
        Effect.mapError((cause) =>
          badKit(version, `unpacking the compile kit failed: ${String(cause)}`),
        ),
      );
      if (Number(result.exitCode) !== 0) {
        return yield* badKit(
          version,
          `unpacking the compile kit failed (tar exited ${String(result.exitCode)}): ${
            result.stderr.trim() || result.stdout.trim()
          }`,
        );
      }
    }),
  ).pipe(Effect.asVoid);

/** A kit's bytes from a release URL. */
const download = (url: string, version: string): Effect.Effect<Uint8Array, ChecksumError> =>
  Effect.gen(function* () {
    const response = yield* HttpClient.get(url);
    if (response.status !== 200) {
      return yield* badKit(
        version,
        `the compile kit download from ${url} answered ${response.status}.`,
      );
    }
    const body = yield* response.arrayBuffer;
    return new Uint8Array(body);
  }).pipe(
    Effect.provide(FetchHttpClient.layer),
    Effect.mapError((cause) =>
      cause instanceof ChecksumError
        ? cause
        : badKit(version, `downloading the compile kit failed: ${String(cause)}`),
    ),
  );

/** Every file under `dir`, as paths relative to it, sorted. */
const listFiles = (
  dir: string,
  version: string,
): Effect.Effect<Array<string>, ChecksumError, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const files: Array<string> = [];
    const pending: Array<string> = [""];
    while (pending.length > 0) {
      const relative = pending.pop()!;
      const entries = yield* fs
        .readDirectoryEntries(path.join(dir, relative))
        .pipe(Effect.mapError(fsError(version, `listing the kit directory failed`)));
      for (const entry of entries) {
        const child = relative.length === 0 ? entry.name : `${relative}/${entry.name}`;
        if (entry.type === "Directory") pending.push(child);
        else files.push(child);
      }
    }
    files.sort();
    return files;
  });

/**
 * Write a directory's tree into a fresh one, and resolve to the SHA-256 of the
 * tree: the sorted `path\0sha256(file)` lines, so a local build is pinned the
 * way a tarball is.
 */
const copyTree = (
  from: string,
  to: string,
  version: string,
): Effect.Effect<string, ChecksumError, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const lines: Array<string> = [];
    for (const relative of yield* listFiles(from, version)) {
      const source = path.join(from, relative);
      const target = path.join(to, relative);
      const bytes = yield* fs
        .readFile(source)
        .pipe(
          Effect.mapError(fsError(version, `reading ${relative} from the kit directory failed`)),
        );
      yield* fs
        .makeDirectory(path.dirname(target), { recursive: true })
        .pipe(Effect.mapError(fsError(version, `creating the kit directory failed`)));
      yield* fs
        .writeFile(target, bytes)
        .pipe(Effect.mapError(fsError(version, `writing ${relative} failed`)));
      lines.push(`${relative}\0${sha256(bytes)}`);
    }
    return sha256(new TextEncoder().encode(lines.join("\n")));
  });

/** Whether `dir` is a directory (rather than a URL or a missing path). */
const isDirectory = (dir: string): Effect.Effect<boolean, never, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const info = yield* fs.stat(dir);
    return info.type === "Directory";
  }).pipe(Effect.catchTag("PlatformError", () => Effect.succeed(false)));

/**
 * Download, verify and unpack the kit of `version` into `cacheDir`, and
 * resolve to the directory it is in. `source` overrides the release URL with
 * a URL or a local directory, for tests and unreleased builds; `checksum`
 * overrides the pinned one.
 *
 * A download must match a pinned SHA-256, from `checksum` or {@link KIT_CHECKSUMS}:
 * a version with neither is an error, never a skip. A local directory is the
 * caller's own build, so it is checked only when a `checksum` (the SHA-256 of
 * its files, as a tarball's is of the tarball) is given.
 *
 * The unpack is atomic: the kit goes into `<cacheDir>/kit-<version>` through a
 * temporary directory and a rename, and a second call for the same version
 * reuses it without another download.
 */
export const ensureKit = (options: {
  readonly version: string;
  readonly host: KitHost;
  readonly cacheDir: string;
  readonly source?: string | undefined;
  readonly checksum?: string | undefined;
}): Effect.Effect<
  string,
  ChecksumError | KitHostUnsupported,
  FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { version, host, cacheDir, source, checksum } = options;
    const target = path.join(cacheDir, `kit-${version}`);

    if (yield* exists(fs, path.join(target, "manifest.json"))) {
      const manifest = yield* readKitManifest(target, version);
      yield* checkHost(manifest, host, version);
      return target;
    }

    yield* fs
      .makeDirectory(cacheDir, { recursive: true })
      .pipe(Effect.mapError(fsError(version, `creating the kit cache ${cacheDir} failed`)));
    const temporary = yield* fs
      .makeTempDirectory({ directory: cacheDir, prefix: `.kit-${version}-` })
      .pipe(
        Effect.mapError(fsError(version, `creating a temporary directory in ${cacheDir} failed`)),
      );
    const unpacked = path.join(temporary, "unpacked");

    yield* Effect.gen(function* () {
      const fromDirectory = source !== undefined ? yield* isDirectory(source) : false;
      if (fromDirectory) {
        yield* fs
          .makeDirectory(unpacked, { recursive: true })
          .pipe(Effect.mapError(fsError(version, "creating the kit directory failed")));
        const actual = yield* copyTree(source!, unpacked, version);
        const pinned = checksum ?? pinnedKitChecksum(version);
        if (pinned !== undefined && pinned.toLowerCase() !== actual) {
          return yield* new ChecksumError({
            artifact: "kit",
            version,
            expected: pinned,
            actual,
            message: `the compile kit at ${source} is not the pinned one: expected SHA-256 ${pinned}, got ${actual}.`,
          });
        }
      } else {
        const url = source ?? kitReleaseUrl(version);
        const expected = checksum ?? pinnedKitChecksum(version);
        if (expected === undefined) {
          return yield* badKit(
            version,
            `no SHA-256 is pinned for the ${version} compile kit. Add it to KIT_CHECKSUMS, or pass checksum, before downloading ${url}.`,
          );
        }
        const bytes = yield* download(url, version);
        const actual = sha256(bytes);
        if (expected.toLowerCase() !== actual) {
          return yield* new ChecksumError({
            artifact: "kit",
            version,
            expected,
            actual,
            message: `the compile kit downloaded from ${url} is not the pinned one: expected SHA-256 ${expected}, got ${actual}.`,
          });
        }
        yield* fs
          .writeFile(path.join(temporary, kitAssetName(version)), bytes)
          .pipe(Effect.mapError(fsError(version, "writing the downloaded kit failed")));
        yield* fs
          .makeDirectory(unpacked, { recursive: true })
          .pipe(Effect.mapError(fsError(version, "creating the kit directory failed")));
        yield* extract(path.join(temporary, kitAssetName(version)), unpacked, version);
      }

      const root = yield* kitRootOf(unpacked, version);
      if (root === undefined) {
        return yield* badKit(
          version,
          `the compile kit holds no manifest.json beside its compile entry (looked in ${unpacked}).`,
        );
      }
      const manifest = yield* readKitManifest(root, version);
      yield* checkHost(manifest, host, version);
      const renamed = yield* Effect.result(fs.rename(root, target));
      if (Result.isFailure(renamed) && !(yield* exists(fs, path.join(target, "manifest.json")))) {
        return yield* badKit(
          version,
          `moving the unpacked kit to ${target} failed: ${renamed.failure.message}.`,
        );
      }
    }).pipe(
      Effect.ensuring(fs.remove(temporary, { recursive: true, force: true }).pipe(Effect.ignore)),
    );

    // A concurrent unpack may have won the rename; either way the target is the kit.
    const manifest = yield* readKitManifest(target, version);
    yield* checkHost(manifest, host, version);
    return target;
  });
