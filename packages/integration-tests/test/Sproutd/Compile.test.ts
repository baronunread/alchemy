import type { SshClient } from "@alchemy.run/hetzner";
import { SshError } from "@alchemy.run/hetzner";
import {
  compileConcurrency,
  compileWorker,
  compileOnBox,
  parseRefusals,
} from "@alchemy.run/sproutd/internal/Compile";
import {
  ensureKit,
  KIT_CHECKSUMS,
  kitAssetName,
  kitHost,
  kitReleaseUrl,
  type KitHost,
} from "@alchemy.run/sproutd/internal/Kit";
import { expect, layer } from "@alchemy.run/test";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Stream from "effect/Stream";

/** The version the fake kit's `manifest.json` names. */
const VERSION = "2026.12.07";

/** The fixture: an entry with the real kit's interface and a manifest beside it. */
const FIXTURE = "fixtures/fake-kit";
const fixtureDir = `${import.meta.dirname}/${FIXTURE}`;

const sha256 = (bytes: Uint8Array): string => {
  const hash = new Bun.CryptoHasher("sha256");
  hash.update(bytes);
  return hash.digest("hex");
};

/** Run a program and resolve to its output; a non-zero exit fails the test as a defect. */
const run = (bin: string, args: string[]) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const result = yield* ChildProcess.make(bin, args, {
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
    );
    expect(Number(result.exitCode)).toBe(0);
    return result;
  });

/** Pack the fake kit into `sproutd-kit-<version>.tar.gz`, the way a release ships it. */
const packFakeKit = (dir: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const archive = path.join(dir, kitAssetName(VERSION));
    yield* run("tar", ["-czf", archive, "-C", path.dirname(fixtureDir), path.basename(fixtureDir)]);
    return yield* fs.readFile(archive);
  });

/** A local HTTP server that answers every request with `body`, and counts them. */
const serve = (body: Uint8Array) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const requests = { count: 0 };
      const server = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: () => {
          requests.count += 1;
          return new Response(new Uint8Array(body));
        },
      });
      return { server, requests };
    }),
    ({ server }) =>
      Effect.sync(() => {
        server.stop(true);
      }),
  );

/** A bundle directory: the wrangler file the pool writes, and the entry it names. */
const makeBundle = (dir: string, name: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fs.makeDirectory(dir, { recursive: true });
    yield* fs.writeFileString(
      path.join(dir, "index.js"),
      `export default { fetch: () => new Response("${name}") };\n`,
    );
    yield* fs.writeFileString(
      path.join(dir, "wrangler.jsonc"),
      `${JSON.stringify({ name, main: "index.js", compatibility_date: "2026-12-01" }, null, 2)}\n`,
    );
    return { wranglerPath: path.join(dir, "wrangler.jsonc"), dir };
  });

/** The lines the fake kit appended to its `spawns.log`. */
const spawns = (kitDir: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    return (yield* fs.readFileString(path.join(kitDir, "spawns.log"))).trim().split("\n");
  });

layer(NodeServices.layer)("sproutd compile kit and cache", (it) => {
  it.effect(
    "names the kit host of a platform and an architecture",
    () =>
      Effect.sync(() => {
        expect(kitHost("linux", "x64")).toBe("linux-x64");
        expect(kitHost("linux", "arm64")).toBe("linux-arm64");
        expect(kitHost("darwin", "arm64")).toBe("macos-arm64");
        expect(kitHost("darwin", "x64")).toBe("macos-x64");
        // No kit runs here: the pool refuses with compile: "box".
        expect(kitHost("win32", "x64")).toBeUndefined();
        expect(kitHost("linux", "ia32")).toBeUndefined();
      }),
    { tags: ["unit", "local"], timeout: 30_000 },
  );

  it.effect(
    "runs one compile per 1.5 GiB free, and never none",
    () =>
      Effect.sync(() => {
        const gib = 1024 ** 3;
        expect(compileConcurrency(0)).toBe(1);
        expect(compileConcurrency(1 * gib)).toBe(1);
        expect(compileConcurrency(3 * gib)).toBe(2);
        expect(compileConcurrency(4.5 * gib)).toBe(3);
        expect(compileConcurrency(8 * gib)).toBe(5);
      }),
    { tags: ["unit", "local"], timeout: 30_000 },
  );

  it.effect(
    "downloads, verifies and unpacks a kit, then reuses it",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const work = yield* fs.makeTempDirectoryScoped({ prefix: "sproutd-kit-test-" });
          const cacheDir = path.join(work, "cache");
          const bytes = yield* packFakeKit(work);
          const { server, requests } = yield* serve(bytes);
          const source = `http://127.0.0.1:${server.port}/${kitAssetName(VERSION)}`;
          const checksum = sha256(bytes);

          const kitDir = yield* ensureKit({
            version: VERSION,
            host: "linux-x64",
            cacheDir,
            source,
            checksum,
          });

          expect(kitDir).toBe(path.join(cacheDir, `kit-${VERSION}`));
          expect(yield* fs.exists(path.join(kitDir, "compile"))).toBe(true);
          const manifest = JSON.parse(yield* fs.readFileString(path.join(kitDir, "manifest.json")));
          expect(manifest.version).toBe(VERSION);
          expect(manifest.hostTargets).toContain("linux-x64");
          expect(requests.count).toBe(1);

          // The second call never touches the network: the unpacked kit is the cache.
          const again = yield* ensureKit({
            version: VERSION,
            host: "linux-x64",
            cacheDir,
            source,
            checksum,
          });
          expect(again).toBe(kitDir);
          expect(requests.count).toBe(1);
        }),
      ),
    { tags: ["unit", "local"], timeout: 120_000 },
  );

  it.effect(
    "refuses a kit whose SHA-256 is not the pinned one",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const work = yield* fs.makeTempDirectoryScoped({ prefix: "sproutd-kit-test-" });
          const bytes = yield* packFakeKit(work);
          const { server } = yield* serve(bytes);
          const error = yield* ensureKit({
            version: VERSION,
            host: "linux-x64",
            cacheDir: path.join(work, "cache"),
            source: `http://127.0.0.1:${server.port}/${kitAssetName(VERSION)}`,
            checksum: "0".repeat(64),
          }).pipe(Effect.flip);
          expect(error._tag).toBe("Sproutd.ChecksumError");
          if (error._tag !== "Sproutd.ChecksumError") return;
          expect(error.artifact).toBe("kit");
          expect(error.expected).toBe("0".repeat(64));
          expect(error.actual).toBe(sha256(bytes));
        }),
      ),
    { tags: ["unit", "local"], timeout: 120_000 },
  );

  it.effect(
    "refuses a version with no pinned SHA-256, instead of skipping the check",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const work = yield* fs.makeTempDirectoryScoped({ prefix: "sproutd-kit-test-" });
          expect(KIT_CHECKSUMS[VERSION]).toBeUndefined();
          const error = yield* ensureKit({
            version: VERSION,
            host: "linux-x64",
            cacheDir: path.join(work, "cache"),
            source: `http://127.0.0.1:9/${kitAssetName(VERSION)}`,
          }).pipe(Effect.flip);
          expect(error._tag).toBe("Sproutd.ChecksumError");
          if (error._tag !== "Sproutd.ChecksumError") return;
          expect(error.message).toContain("no SHA-256 is pinned");
          expect(kitReleaseUrl(VERSION)).toBe(
            `https://github.com/sproutboat/sproutd/releases/download/v${VERSION}/${kitAssetName(VERSION)}`,
          );
        }),
      ),
    { tags: ["unit", "local"], timeout: 60_000 },
  );

  it.effect(
    "takes a local directory as its source, and verifies it when a checksum is given",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const cacheDir = path.join(
            yield* fs.makeTempDirectoryScoped({ prefix: "sproutd-kit-test-" }),
            "cache",
          );

          const kitDir = yield* ensureKit({
            version: VERSION,
            host: "macos-arm64",
            cacheDir,
            source: fixtureDir,
          });
          // A copy, not the fixture: the kit writes its Zig and caches beside itself.
          expect(kitDir).toBe(path.join(cacheDir, `kit-${VERSION}`));
          expect(yield* fs.exists(path.join(fixtureDir, "spawns.log"))).toBe(false);

          const wrong = yield* ensureKit({
            version: VERSION,
            host: "macos-arm64",
            cacheDir: path.join(cacheDir, "..", "other"),
            source: fixtureDir,
            checksum: "1".repeat(64),
          }).pipe(Effect.flip);
          expect(wrong._tag).toBe("Sproutd.ChecksumError");
        }),
      ),
    { tags: ["unit", "local"], timeout: 60_000 },
  );

  it.effect(
    'refuses a host the kit\'s manifest does not list, and points at compile: "box"',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const work = yield* fs.makeTempDirectoryScoped({ prefix: "sproutd-kit-test-" });
          const cacheDir = path.join(work, "cache");
          // A kit that only knows Linux, as a release for x86-64 boxes would.
          const linuxOnly = path.join(work, "linux-only");
          yield* fs.makeDirectory(linuxOnly, { recursive: true });
          yield* fs.copy(path.join(fixtureDir, "compile"), path.join(linuxOnly, "compile"));
          const manifest = JSON.parse(
            yield* fs.readFileString(path.join(fixtureDir, "manifest.json")),
          );
          yield* fs.writeFileString(
            path.join(linuxOnly, "manifest.json"),
            JSON.stringify({ ...manifest, hostTargets: ["linux-x64"] }),
          );

          const error = yield* ensureKit({
            version: VERSION,
            host: "macos-arm64" as KitHost,
            cacheDir,
            source: linuxOnly,
          }).pipe(Effect.flip);
          expect(error._tag).toBe("Sproutd.KitHostUnsupported");
          if (error._tag !== "Sproutd.KitHostUnsupported") return;
          expect(error.host).toBe("macos-arm64");
          expect(error.supported).toEqual(["linux-x64"]);
          expect(error.message).toContain('compile: "box"');
        }),
      ),
    { tags: ["unit", "local"], timeout: 60_000 },
  );

  it.effect(
    "refuses a manifest for another version",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const cacheDir = path.join(
            yield* fs.makeTempDirectoryScoped({ prefix: "sproutd-kit-test-" }),
            "cache",
          );
          const error = yield* ensureKit({
            version: "2026.12.22",
            host: "linux-x64",
            cacheDir,
            source: fixtureDir,
          }).pipe(Effect.flip);
          expect(error._tag).toBe("Sproutd.ChecksumError");
          if (error._tag !== "Sproutd.ChecksumError") return;
          expect(error.message).toContain(`is for version ${VERSION}`);
        }),
      ),
    { tags: ["unit", "local"], timeout: 60_000 },
  );

  it.effect(
    "compiles a bundle into the three files, then answers the second call from the cache",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const work = yield* fs.makeTempDirectoryScoped({ prefix: "sproutd-compile-test-" });
          const kitDir = yield* ensureKit({
            version: VERSION,
            host: "linux-x64",
            cacheDir: path.join(work, "cache"),
            source: fixtureDir,
          });
          const bundle = yield* makeBundle(path.join(work, "bundle"), "hello");
          const options = {
            name: "hello",
            kitDir,
            wranglerPath: bundle.wranglerPath,
            outDir: path.join(work, "out"),
            cacheDir: path.join(work, "cache"),
          };

          const first = yield* compileWorker(options);
          expect(first.cached).toBe(false);
          expect(first.dir).toBe(options.outDir);
          for (const file of ["module.so", "wrangler.jsonc", "build.json"]) {
            expect(yield* fs.exists(path.join(options.outDir, file))).toBe(true);
          }
          expect(yield* fs.readFileString(path.join(options.outDir, "module.so"))).toContain(
            "fake module for hello",
          );
          expect((yield* spawns(kitDir)).filter((line) => line.startsWith("start"))).toHaveLength(
            1,
          );

          const second = yield* compileWorker({ ...options, outDir: path.join(work, "out-again") });
          expect(second.cached).toBe(true);
          expect(yield* fs.exists(path.join(work, "out-again", "module.so"))).toBe(true);
          // The cache answered: the kit did not run a second time.
          expect((yield* spawns(kitDir)).filter((line) => line.startsWith("start"))).toHaveLength(
            1,
          );
        }),
      ),
    { tags: ["unit", "local"], timeout: 120_000 },
  );

  it.effect(
    "turns exit 2 into a refusal that lists each reason",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const work = yield* fs.makeTempDirectoryScoped({ prefix: "sproutd-compile-test-" });
          const kitDir = yield* ensureKit({
            version: VERSION,
            host: "linux-x64",
            cacheDir: path.join(work, "cache"),
            source: fixtureDir,
          });
          const bundle = yield* makeBundle(path.join(work, "bundle"), "refuse-me");
          const error = yield* compileWorker({
            name: "refuse-me",
            kitDir,
            wranglerPath: bundle.wranglerPath,
            outDir: path.join(work, "out"),
            cacheDir: path.join(work, "cache"),
          }).pipe(Effect.flip);
          expect(error._tag).toBe("Sproutd.CompileRefused");
          if (error._tag !== "Sproutd.CompileRefused") return;
          expect(error.worker).toBe("refuse-me");
          expect(error.reasons).toEqual([
            "hyperdrive: sproutd has no engine for the hyperdrive binding",
            "durable_objects: a Durable Object names a class in another script",
          ]);
          expect(error.message).toContain("hyperdrive");
          // Nothing was written for a refused app.
          expect(yield* fs.exists(path.join(work, "out", "module.so"))).toBe(false);
        }),
      ),
    { tags: ["unit", "local"], timeout: 120_000 },
  );

  it.effect(
    "reports a crash with the last 50 lines of stderr",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const work = yield* fs.makeTempDirectoryScoped({ prefix: "sproutd-compile-test-" });
          const kitDir = yield* ensureKit({
            version: VERSION,
            host: "linux-x64",
            cacheDir: path.join(work, "cache"),
            source: fixtureDir,
          });
          const bundle = yield* makeBundle(path.join(work, "bundle"), "crash-me");
          const error = yield* compileWorker({
            name: "crash-me",
            kitDir,
            wranglerPath: bundle.wranglerPath,
            outDir: path.join(work, "out"),
            cacheDir: path.join(work, "cache"),
          }).pipe(Effect.flip);
          expect(error._tag).toBe("Sproutd.CompileFailed");
          if (error._tag !== "Sproutd.CompileFailed") return;
          expect(error.exitCode).toBe(3);
          const lines = error.stderr.split("\n");
          expect(lines).toHaveLength(50);
          expect(lines[0]).toBe("crash line 11");
          expect(lines[49]).toBe("crash line 60");
        }),
      ),
    { tags: ["unit", "local"], timeout: 120_000 },
  );

  it.effect(
    "runs no more compiles at once than the cap",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const work = yield* fs.makeTempDirectoryScoped({ prefix: "sproutd-compile-test-" });
          const kitDir = yield* ensureKit({
            version: VERSION,
            host: "linux-x64",
            cacheDir: path.join(work, "cache"),
            source: fixtureDir,
          });
          // Every run of the fake kit lasts long enough to overlap.
          yield* fs.writeFileString(path.join(kitDir, "delay-ms"), "400");
          const cacheDir = path.join(work, "cache");
          const workers = [];
          for (let index = 0; index < 4; index += 1) {
            const bundle = yield* makeBundle(path.join(work, `bundle-${index}`), `worker-${index}`);
            workers.push(
              compileWorker({
                name: `worker-${index}`,
                kitDir,
                wranglerPath: bundle.wranglerPath,
                outDir: path.join(work, `out-${index}`),
                cacheDir,
                maxConcurrent: 2,
              }),
            );
          }
          const started = Date.now();
          yield* Effect.forEach(workers, (worker) => worker, { concurrency: "unbounded" });
          const elapsed = Date.now() - started;

          const events: Array<{ at: number; delta: number }> = [];
          for (const line of yield* spawns(kitDir)) {
            const [kind, at] = line.split(" ");
            events.push({ at: Number(at), delta: kind === "start" ? 1 : -1 });
          }
          expect(events.length).toBe(8);
          events.sort((a, b) => a.at - b.at || a.delta - b.delta);
          let running = 0;
          let peak = 0;
          for (const event of events) {
            running += event.delta;
            peak = Math.max(peak, running);
          }
          expect(peak).toBe(2);
          // Two rounds of two: the four 400 ms compiles could not have run at once.
          expect(elapsed).toBeGreaterThanOrEqual(800);
        }),
      ),
    { tags: ["unit", "local"], timeout: 180_000 },
  );

  it.effect(
    "compiles on the box through an SSH client: upload the inputs, run there, download the three files",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const work = yield* fs.makeTempDirectoryScoped({ prefix: "sproutd-compile-test-" });
          const kitDir = yield* ensureKit({
            version: VERSION,
            host: "linux-x64",
            cacheDir: path.join(work, "cache"),
            source: fixtureDir,
          });
          const bundle = yield* makeBundle(path.join(work, "bundle"), "on-the-box");
          // A stand-in for the box: the same commands, on this machine.
          const ssh = yield* localSsh();
          const outDir = path.join(work, "out");
          const result = yield* compileOnBox({
            name: "on-the-box",
            ssh,
            wranglerPath: bundle.wranglerPath,
            outDir,
            kitDir,
          });
          expect(result.cached).toBe(false);
          expect(yield* fs.readFileString(path.join(outDir, "module.so"))).toContain(
            "fake module for on-the-box",
          );
          expect(yield* fs.exists(path.join(outDir, "wrangler.jsonc"))).toBe(true);
          expect(yield* fs.exists(path.join(outDir, "build.json"))).toBe(true);
        }),
      ),
    { tags: ["unit", "local"], timeout: 120_000 },
  );

  it.effect(
    "parses a refusal that is not JSON as it is, and keeps no empty line",
    () =>
      Effect.sync(() => {
        expect(
          parseRefusals('{"reason":"a","field":"b"}\n\nplain words\n{"reason":"c"}\n'),
        ).toEqual(["b: a", "plain words", "c"]);
      }),
    { tags: ["unit", "local"], timeout: 30_000 },
  );
});

/** An `SshClient` that runs its commands on this machine, so compileOnBox is tested without a box. */
const localSsh = (): Effect.Effect<SshClient, never, ChildProcessSpawner.ChildProcessSpawner> =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const exec = (command: string) =>
      Effect.gen(function* () {
        const result = yield* ChildProcess.make("bash", ["-lc", command], {
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
          detached: false,
        }).pipe(
          (spawned) => spawner.spawn(spawned),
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
          Effect.mapError((cause) => new SshError({ message: `local ssh: ${cause.message}` })),
        );
        const code = Number(result.exitCode);
        if (code !== 0) {
          return yield* new SshError({
            message: `local ssh: exit ${code}`,
            command,
            code,
            stderr: result.stderr,
          });
        }
        return { stdout: result.stdout, stderr: result.stderr, code };
      });
    const scp = (local: string | Uint8Array<ArrayBufferLike>, remote: string) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fs.makeDirectory(path.dirname(remote), { recursive: true });
        if (typeof local === "string") yield* fs.copyFile(local, remote);
        else yield* fs.writeFile(remote, local);
      }).pipe(Effect.mapError((cause) => new SshError({ message: `local ssh: ${cause.message}` })));
    return { exec, scp } satisfies SshClient;
  });
