/**
 * Hot deploys (plan 2.3) against a real `sproutd serve` on a Linux box:
 * releases outside the watched folder, an atomic symlink swap, `secrets.env`,
 * reload over the operator socket, and a probe of `GET /apps` — two apps, a
 * no-op second sync, 20 deploys under load, a removed app and a secret
 * changed without a new module.
 *
 * The box is a boat VM: it needs sshd on `127.0.0.1:22` with a test key, a
 * `sproutd` user (the one `Sproutd.Install` makes), `sudo` and `curl`, and a
 * built `sproutd` (the newest generation, or `native-host` from a build)
 * whose `--runtime` directory holds the stand-in module of
 * `sproutd/test/sproutd-serve-smoke.ts` (a module whose text is the app's
 * answer, plus `/env?name=`), so a deploy is visible in what the app says and
 * every check is about the front door, not the runtime.
 *
 * The test is off unless `SPROUTD_APPS_SYNC_BOX=1`; it reads the box's paths
 * from the environment (see `config` below) and never prints a secret.
 */
import * as NodeChildProcess from "node:child_process";
import * as http from "node:http";
import type { SshClient } from "@alchemy.run/hetzner";
import { syncApps } from "@alchemy.run/sproutd/internal/AppsSync";
import { openBoxSsh } from "@alchemy.run/sproutd/internal/BoxSsh";
import { expect, it } from "@alchemy.run/test";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";

/** What the box fixture needs: files, paths, a process spawner, and the randomness `openSshClient` writes its key with. */
const services = Layer.merge(NodeServices.layer, SecureRandom.layerWebCrypto);

/** The box's paths, as the VM's setup script exports them. */
const box = process.env.SPROUTD_APPS_SYNC_BOX === "1";
const config = {
  /** The private key that logs into the box as `user`. */
  keyPath: process.env.SPROUTD_APPS_SYNC_KEY ?? "",
  /** The `sproutd` binary (or a link to `native-host`) on the box. */
  sproutd: process.env.SPROUTD_APPS_SYNC_SPROUTD ?? "",
  /**
   * The runtime directory: `module-a.so` is the stand-in module
   * (`proof/serve-module.so` from a build's `generation/native-host/`) beside
   * an empty `libsprout-native.so`, as `sproutd-serve-smoke.ts` lays it out.
   * Not a release's directory: its real `module-a.so` cannot load the text
   * modules this suite deploys, and every app reads as "not loaded".
   */
  runtimeDir: process.env.SPROUTD_APPS_SYNC_RUNTIME ?? "",
  /** The user `sproutd serve` runs as; the test reaches it with `sudo`. */
  runAs: process.env.SPROUTD_APPS_SYNC_RUNAS ?? "sproutd",
  /** The SSH user. */
  user: process.env.SPROUTD_APPS_SYNC_USER ?? "root",
  /** The daemon's listen address. */
  listen: process.env.SPROUTD_APPS_SYNC_LISTEN ?? "127.0.0.1:18787",
};

const missingConfig = () =>
  Object.entries(config)
    .filter(([, value]) => value === "")
    .map(([key]) => key);

/** `name.test` routes, and a per-app `dev.port` the way the pool writes one (Q3, slice D3). */
const wranglerOf = (name: string, port: number) =>
  `${JSON.stringify(
    {
      name,
      routes: [`${name}.test/*`],
      dev: { port },
    },
    null,
    2,
  )}\n`;

/** A request to the box's daemon with a chosen `Host` header: `curl --resolve` does the same. */
const get = (port: number, host: string, path: string) =>
  Effect.callback<{ status: number; body: string }>((resume, signal) => {
    let done = false;
    const finish = (status: number, body: string) => {
      if (done) return;
      done = true;
      resume(Effect.succeed({ status, body }));
    };
    const request = http.request(
      {
        host: "127.0.0.1",
        port,
        path,
        headers: { Host: `${host}:${port}` },
        agent: false,
        timeout: 10_000,
      },
      (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => (body += chunk));
        response.on("end", () => finish(response.statusCode ?? 0, body));
      },
    );
    signal.addEventListener("abort", () => request.destroy());
    request.on("timeout", () => {
      request.destroy();
      finish(0, "timeout");
    });
    request.on("error", (error) => finish(0, String(error.message)));
    request.end();
  });

/** The app ids `GET /apps` reports, read the way the sync reads them: on the box, over the operator socket. */
const appIds = (ssh: SshClient, stateDir: string) =>
  Effect.gen(function* () {
    const script = [
      "curl",
      "-fsS",
      "--max-time",
      "30",
      `--unix-socket "$(cat ${stateDir}/admin.path)"`,
      `-H "Authorization: Bearer $(cat ${stateDir}/admin.token)"`,
      "http://sproutd/apps",
    ].join(" ");
    const result = yield* ssh.exec(`sudo -u sproutd sh -c '${script}'`);
    const rows: unknown = JSON.parse(result.stdout);
    if (!Array.isArray(rows)) throw new Error("GET /apps did not answer with a JSON array");
    return rows.map((row) => (row as { id: string }).id);
  });

it.live.skipIf(!box)(
  "hot-deploys two apps, then a change, a secret and a removal",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const missing = missingConfig();
      if (missing.length > 0) {
        return yield* Effect.die(`SPROUTD_APPS_SYNC_BOX is set but ${missing.join(", ")} is not`);
      }
      const port = Number(config.listen.slice(config.listen.lastIndexOf(":") + 1));

      // The local app folders the sync uploads, and the box's folders for
      // this run. Everything lives under one scratch directory, so a failed
      // run leaves nothing behind after the VM is deleted.
      const scratch = yield* fs.makeTempDirectory({ prefix: "sproutd-apps-sync-" });
      const src = path.join(scratch, "src");
      const stateDir = path.join(scratch, "state");
      const appsDir = path.join(scratch, "apps");
      const releasesDir = path.join(scratch, "releases");
      yield* fs.makeDirectory(src, { recursive: true });

      const ssh = yield* openBoxSsh({
        host: "127.0.0.1",
        user: config.user,
        privateKey: yield* fs.readFileString(config.keyPath),
      });
      // The daemon runs as the install's user and owns its state; the
      // scratch directory is root's, so it has to be traversable.
      yield* ssh.exec(
        `chmod 0755 '${scratch}' && mkdir -p '${stateDir}' '${appsDir}' '${releasesDir}' && ` +
          `sudo -n chown '${config.runAs}' '${stateDir}'`,
      );

      const serveArgs = [
        "serve",
        appsDir,
        "--runtime",
        config.runtimeDir,
        "--state",
        stateDir,
        "--listen",
        config.listen,
        "--shutdown-delay-ms",
        "0",
        "--remove-grace-ms",
        "1000",
        "--rescan-ms",
        "500",
      ];
      let log = "";
      const child = NodeChildProcess.spawn(
        "sudo",
        ["-n", "-u", config.runAs, config.sproutd, ...serveArgs],
        {
          stdio: "pipe",
          env: process.env,
        },
      );
      child.stdout.on("data", (chunk: Buffer) => (log += chunk.toString()));
      child.stderr.on("data", (chunk: Buffer) => (log += chunk.toString()));
      const stopServe = Effect.sync(() => {
        if (child.exitCode !== null) return;
        child.kill("SIGTERM");
      });

      const run = Effect.gen(function* () {
        // A server that exits on its own (a missing user, a bad path) fails the test with its log.
        const up = yield* Effect.sync(() => log.includes("admin API")).pipe(
          Effect.repeat({
            schedule: Schedule.spaced(Duration.millis(100)),
            until: (ready) => ready || child.exitCode !== null,
            times: 300,
          }),
        );
        if (!up) return yield* Effect.die(`sproutd serve did not start: ${log.slice(0, 800)}`);

        const writeApp = (name: string, text: string, devPort: number) =>
          Effect.gen(function* () {
            const dir = path.join(src, name);
            yield* fs.makeDirectory(dir, { recursive: true });
            yield* fs.writeFileString(path.join(dir, "module.so"), `${text}\n`);
            yield* fs.writeFileString(path.join(dir, "wrangler.jsonc"), wranglerOf(name, devPort));
            yield* fs.writeFileString(path.join(dir, "build.json"), '{"schema":1}\n');
          });
        const appOf = (name: string, devPort: number, secret?: string) => ({
          name,
          dir: path.join(src, name),
          secrets:
            secret === undefined
              ? ({} as Record<string, Redacted.Redacted<string>>)
              : { SECRET: Redacted.make(secret) },
        });
        const sync = (options: {
          apps: ReadonlyArray<{
            name: string;
            dir: string;
            secrets: Record<string, Redacted.Redacted<string>>;
          }>;
          removeMissing?: boolean;
        }) =>
          syncApps({
            ssh,
            appsDir,
            releasesDir,
            apps: options.apps,
            removeMissing: options.removeMissing ?? false,
            host: "127.0.0.1",
            stateDir,
            timeoutMs: 60_000,
          });

        // ---- 1. the first sync: both apps, one secret ----
        const secretA = "s3cr3t-value-a1";
        const secretB = "s3cr3t-value-b2";
        yield* writeApp("sync-api", "sync-api v1", 21001);
        yield* writeApp("sync-web", "sync-web v1", 21002);
        const first = yield* sync({
          apps: [appOf("sync-api", 21001, secretA), appOf("sync-web", 21002)],
        });
        expect(first.deployed).toEqual(["sync-api", "sync-web"]);
        expect(first.unchanged).toEqual([]);
        expect(first.removed).toEqual([]);
        expect((yield* get(port, "sync-api.test", "/")).body).toBe("sync-api v1");
        expect((yield* get(port, "sync-web.test", "/")).body).toBe("sync-web v1");
        expect((yield* get(port, "sync-api.test", "/env?name=SECRET")).body).toBe(secretA);
        expect((yield* get(port, "sync-web.test", "/env?name=SECRET")).body).toBe("(unset)");
        // Nothing is staged in the watched folder: every entry there is a symlink.
        yield* ssh.exec(
          `test -z "$(find '${appsDir}' -mindepth 1 -maxdepth 1 ! -type l)" || ` +
            `{ echo "a non-symlink is in the watched folder"; find '${appsDir}' -mindepth 1 -maxdepth 1; exit 1; }`,
        );
        // The daemon reads the release and nobody else can; it cannot rewrite it.
        const modes = yield* ssh.exec(
          `sudo -n stat -c '%a %U:%G %n' '${appsDir}/sync-api/secrets.env' '${appsDir}/sync-api/module.so'`,
        );
        expect(modes.stdout).toContain("440 root:sproutd ");
        expect(modes.stdout).toContain("640 root:sproutd ");

        // ---- 2. a second sync with no change uploads nothing ----
        const releasesBefore = (yield* ssh.exec(`ls -1A '${releasesDir}'`)).stdout;
        const second = yield* sync({
          apps: [appOf("sync-api", 21001, secretA), appOf("sync-web", 21002)],
        });
        expect(second.deployed).toEqual([]);
        expect(second.unchanged).toEqual(["sync-api", "sync-web"]);
        const releasesAfter = (yield* ssh.exec(`ls -1A '${releasesDir}'`)).stdout;
        expect(releasesAfter.trim().split("\n").filter(Boolean).sort()).toEqual(
          releasesBefore.trim().split("\n").filter(Boolean).sort(),
        );

        // ---- 3. 20 deploys of one app under load ----
        // The load is a bun loop in its own process (as the plan's test does):
        // it answers with what it counted when asked to stop.
        const versions = Array.from({ length: 21 }, (_, i) => `sync-api v${i + 1}`);
        const loadOut = path.join(scratch, "load.json");
        const loadCode = [
          'const http = require("node:http");',
          'const fs = require("node:fs");',
          `const port = ${port};`,
          `const host = ${JSON.stringify("sync-api.test")};`,
          `const out = ${JSON.stringify(loadOut)};`,
          "let ok = 0, failed = 0;",
          "function once() {",
          "  return new Promise((done) => {",
          '    const req = http.request({ host: "127.0.0.1", port, path: "/", headers: { Host: host + ":" + port }, agent: false, timeout: 5000 }, (res) => {',
          '      let body = "";',
          '      res.on("data", (chunk) => (body += chunk));',
          '      res.on("end", () => done(res.statusCode === 200 && body.startsWith("sync-api v")));',
          "    });",
          '    req.on("timeout", () => { req.destroy(); done(false); });',
          '    req.on("error", () => done(false));',
          "    req.end();",
          "  });",
          "}",
          'process.on("SIGTERM", () => { fs.writeFileSync(out, JSON.stringify({ ok, failed })); process.exit(0); });',
          "(async () => { for (;;) { if (await once()) ok++; else failed++; } })();",
        ].join("\n");
        const load = NodeChildProcess.spawn(process.execPath, ["-e", loadCode], {
          stdio: "ignore",
        });
        const stopLoad = Effect.sync(() => {
          if (load.exitCode === null) load.kill("SIGTERM");
        });
        yield* Effect.forEach(
          versions.slice(1),
          (version) =>
            Effect.gen(function* () {
              yield* writeApp("sync-api", version, 21001);
              const result = yield* sync({
                apps: [appOf("sync-api", 21001, secretA), appOf("sync-web", 21002)],
              });
              expect(result.deployed).toEqual(["sync-api"]);
              // `GET /apps` never lists one name twice while the version swaps.
              const ids = yield* appIds(ssh, stateDir);
              expect(new Set(ids).size).toBe(ids.length);
              expect([...ids].sort()).toEqual(["sync-api", "sync-web"]);
            }),
          { concurrency: 1 },
        ).pipe(Effect.ensuring(stopLoad));
        const counts = yield* fs.readFileString(loadOut).pipe(
          Effect.map((text) => JSON.parse(text) as { ok: number; failed: number }),
          Effect.retry({ times: 50, schedule: Schedule.spaced(Duration.millis(100)) }),
        );
        expect(counts.failed).toBe(0);
        expect(counts.ok).toBeGreaterThan(100);
        expect(log).not.toContain("already routed to");
        expect(log).not.toContain("address already in use");
        expect(log).not.toContain("EADDRINUSE");

        // ---- 3b. two syncs at once: the lock on the box runs them one after the other ----
        yield* writeApp("sync-api", "sync-api v22", 21001);
        const sameTime = yield* Effect.all(
          [
            sync({ apps: [appOf("sync-api", 21001, secretA), appOf("sync-web", 21002)] }),
            sync({ apps: [appOf("sync-api", 21001, secretA), appOf("sync-web", 21002)] }),
          ],
          { concurrency: 2 },
        );
        // One of them deployed; the other waited, then found it confirmed.
        expect(sameTime.map((result) => result.deployed.join(",")).sort()).toEqual([
          "",
          "sync-api",
        ]);
        expect((yield* get(port, "sync-api.test", "/")).body).toBe("sync-api v22");
        versions.push("sync-api v22");

        // ---- 4. a secret change is live with no new module ----
        const secretsOnly = yield* sync({
          apps: [appOf("sync-api", 21001, secretB), appOf("sync-web", 21002)],
        });
        expect(secretsOnly.deployed).toEqual(["sync-api"]);
        expect(secretsOnly.unchanged).toEqual(["sync-web"]);
        expect((yield* get(port, "sync-api.test", "/env?name=SECRET")).body).toBe(secretB);
        // The module did not change: the same app, the same version.
        expect((yield* get(port, "sync-api.test", "/")).body).toBe(versions.at(-1));

        // ---- 4b. an asset name a shell would run is sent as a name, never run ----
        const marker = "apps-sync-pwned";
        yield* ssh.exec(`rm -f "$HOME/${marker}" '/${marker}' '${releasesDir}/${marker}'`);
        const evil = path.join(src, "sync-web", "assets", `$(touch ${marker})`);
        yield* fs.makeDirectory(evil, { recursive: true });
        yield* fs.writeFileString(path.join(evil, "x.txt"), "asset\n");
        yield* fs.writeFileString(
          path.join(src, "sync-web", "assets", "`touch " + marker + "`.txt"),
          "asset\n",
        );
        const withAssets = yield* sync({
          apps: [appOf("sync-api", 21001, secretB), appOf("sync-web", 21002)],
        });
        expect(withAssets.deployed).toEqual(["sync-web"]);
        const literal = yield* ssh.exec(
          `sudo -n test -f '${appsDir}/sync-web/assets/$(touch ${marker})/x.txt' && echo literal`,
        );
        expect(literal.stdout.trim()).toBe("literal");
        const pwned = yield* ssh.exec(
          `sudo -n sh -c 'ls "$HOME/${marker}" "/${marker}" "${releasesDir}/${marker}" /root/${marker} 2>/dev/null || true'; ls "$HOME/${marker}" 2>/dev/null || true`,
        );
        expect(pwned.stdout.trim()).toBe("");

        // ---- 4c. secrets.env is never readable by others, not even mid-sync ----
        // A watcher on the box lists every secrets.env and staging folder it sees
        // that anyone but root and the sproutd group could read.
        const seen = path.join(scratch, "seen.txt");
        const stop = path.join(scratch, "seen.stop");
        const watcher = NodeChildProcess.spawn(
          "sudo",
          [
            "-n",
            "sh",
            "-c",
            `: > '${seen}'; while [ ! -e '${stop}' ]; do find '${releasesDir}' \\( -name secrets.env -perm /0004 \\) -o \\( -name 'secrets.env' ! -group sproutd -perm /0044 \\) -o \\( -name '.staging-*' -perm /0007 \\) -o \\( -name '.staging-*' ! -group sproutd -perm /0070 \\) 2>/dev/null >> '${seen}'; done`,
          ],
          { stdio: "ignore" },
        );
        yield* sync({
          apps: [appOf("sync-api", 21001, "s3cr3t-value-c3"), appOf("sync-web", 21002)],
        }).pipe(
          // The watcher stops itself when the stop file appears (no signals to guess at).
          Effect.ensuring(
            fs.writeFileString(stop, "").pipe(
              Effect.andThen(
                Effect.sync(() => watcher.exitCode !== null).pipe(
                  Effect.repeat({
                    schedule: Schedule.spaced(Duration.millis(100)),
                    until: (done) => done,
                    times: 50,
                  }),
                ),
              ),
              Effect.ignore,
            ),
          ),
        );
        const exposed = (yield* ssh.exec(`cat '${seen}' 2>/dev/null || true`)).stdout.trim();
        expect(exposed).toBe("");

        // ---- 4d. a deploy the box refuses is rolled back, and a retry checks again ----
        const goodRelease = (yield* ssh.exec(`readlink '${appsDir}/sync-web'`)).stdout.trim();
        const badDir = path.join(src, "sync-web");
        yield* fs.writeFileString(path.join(badDir, "module.so"), "sync-web broken\n");
        // A field sproutd does not know: the app is refused, the old one keeps serving.
        yield* fs.writeFileString(
          path.join(badDir, "wrangler.jsonc"),
          `${JSON.stringify({ name: "sync-web", routes: ["sync-web.test/*"], compatability_date: "2026-01-01" })}\n`,
        );
        const badSync = (timeoutMs: number) =>
          syncApps({
            ssh,
            appsDir,
            releasesDir,
            apps: [appOf("sync-api", 21001, "s3cr3t-value-c3"), appOf("sync-web", 21002)],
            removeMissing: false,
            host: "127.0.0.1",
            stateDir,
            timeoutMs,
          }).pipe(Effect.result);
        const started = Date.now();
        const firstBad = yield* badSync(8_000);
        // The deadline holds: 8 s for the reload and the probe, plus the rollback.
        expect(Date.now() - started).toBeLessThan(40_000);
        expect(firstBad._tag).toBe("Failure");
        if (firstBad._tag === "Failure") expect(firstBad.failure.message).toContain("Rolled back");
        expect((yield* ssh.exec(`readlink '${appsDir}/sync-web'`)).stdout.trim()).toBe(goodRelease);
        expect((yield* get(port, "sync-web.test", "/")).body).toBe("sync-web v1");
        // The same inputs again: not "unchanged", deployed and checked again.
        const secondBad = yield* badSync(8_000);
        expect(secondBad._tag).toBe("Failure");
        expect((yield* ssh.exec(`readlink '${appsDir}/sync-web'`)).stdout.trim()).toBe(goodRelease);
        // Fixed forward.
        yield* writeApp("sync-web", "sync-web v2", 21002);
        const fixed = yield* sync({
          apps: [appOf("sync-api", 21001, "s3cr3t-value-c3"), appOf("sync-web", 21002)],
        });
        expect(fixed.deployed).toEqual(["sync-web"]);
        expect((yield* get(port, "sync-web.test", "/")).body).toBe("sync-web v2");

        // ---- 5. a removed app is unhosted, its data kept ----
        const removed = yield* sync({
          apps: [appOf("sync-api", 21001, secretA)],
          removeMissing: true,
        });
        expect(removed.removed).toEqual(["sync-web"]);
        yield* ssh.exec(`test ! -e '${appsDir}/sync-web'`);
        yield* ssh.exec(
          `test -z "$(ls -1A '${releasesDir}' | grep -E '^sync-web-[0-9a-f]{16}$' || true)"`,
        );
        expect((yield* get(port, "sync-web.test", "/")).status).toBe(404);
        expect(yield* appIds(ssh, stateDir)).not.toContain("sync-web");

        // ---- 6. nothing left, and no secret in any log ----
        const cleared = yield* sync({ apps: [], removeMissing: true });
        expect(cleared.removed).toEqual(["sync-api"]);
        yield* ssh.exec(`test -z "$(find '${appsDir}' -mindepth 1 -maxdepth 1)"`);
        // Only the sync lock and the box's naming key stay (no release, staging folder or marker).
        const left = yield* ssh.exec(`ls -1A '${releasesDir}'`);
        expect(left.stdout.trim().split("\n").filter(Boolean).sort()).toEqual([
          ".lock",
          ".name-key",
        ]);
        expect(log).not.toContain(secretA);
        expect(log).not.toContain(secretB);
      });

      yield* run.pipe(
        // A sync the box did not confirm says only "not loaded"; the daemon's
        // own log says why. The usual cause is the runtime: the release's
        // `module-a.so` aborts on the stand-in's text modules ("app N
        // initialization failed: status=134"). Fail once, with that log.
        Effect.catchTag("Sproutd.AppsSyncFailed", (error) =>
          Effect.die(
            [
              error.message,
              ...(log.includes("initialization failed")
                ? [
                    `An app module failed to initialize: ${config.runtimeDir}/module-a.so must be the ` +
                      "serve smoke's stand-in (proof/serve-module.so from the generation's native-host/), " +
                      "not the release's runtime.",
                  ]
                : []),
              "--- sproutd serve log (tail) ---",
              log.slice(-2000),
            ].join("\n"),
          ),
        ),
        Effect.ensuring(stopServe),
        Effect.ensuring(Effect.sleep(Duration.millis(500))),
        Effect.ensuring(stopServe),
        Effect.ensuring(fs.remove(scratch, { recursive: true, force: true }).pipe(Effect.ignore)),
      );
    }).pipe(Effect.provide(services)),
  // A wrong runtime fails the same way every time: no retries.
  { tags: ["local", "provider:sproutd"], timeout: 600_000, retry: 0 },
);

// The path that needs no box: what the sync refuses before it touches one.
it.effect(
  "refuses a secret with a newline before it reaches the box",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectory({ prefix: "sproutd-apps-sync-unit-" });
      yield* fs.writeFileString(path.join(dir, "module.so"), "hello\n");
      yield* fs.writeFileString(path.join(dir, "wrangler.jsonc"), wranglerOf("unit", 21003));
      const result = yield* syncApps({
        ssh: {
          host: "192.0.2.1",
          hostKey: "ssh-ed25519 AAAA",
          exec: () => Effect.die("the box must not be touched"),
          scp: () => Effect.die("the box must not be touched"),
          run: () => Effect.die("the box must not be touched"),
          hold: () => Effect.die("the box must not be touched"),
          close: Effect.void,
        },
        appsDir: "/srv/sproutd/apps",
        releasesDir: "/srv/sproutd/releases",
        apps: [
          {
            name: "unit",
            dir,
            secrets: { SECRET: Redacted.make("two\nlines") },
          },
        ],
        removeMissing: false,
      }).pipe(
        Effect.result,
        Effect.ensuring(fs.remove(dir, { recursive: true, force: true }).pipe(Effect.ignore)),
      );
      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure") {
        expect(result.failure._tag).toBe("Sproutd.AppsSyncFailed");
        if (result.failure._tag === "Sproutd.AppsSyncFailed") {
          expect(result.failure.step).toBe("secrets");
        }
        expect(result.failure.message).not.toContain("two");
      }
    }).pipe(Effect.provide(services)),
  { tags: ["unit", "provider:sproutd"], timeout: 30_000 },
);

it.live.skipIf(!box)(
  "pins the box's host key on first contact and refuses a box that presents another",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const privateKey = yield* fs.readFileString(config.keyPath);
      const first = yield* openBoxSsh({ host: "127.0.0.1", user: config.user, privateKey });
      const keys = yield* first.exec("cat /etc/ssh/ssh_host_*_key.pub");
      yield* first.close;
      expect(keys.stdout).toContain(first.hostKey);

      // The recorded key pins the next session; another key is refused before anything runs.
      const again = yield* openBoxSsh({
        host: "127.0.0.1",
        user: config.user,
        privateKey,
        hostKey: first.hostKey,
      });
      yield* again.close;
      const other = yield* openBoxSsh({
        host: "127.0.0.1",
        user: config.user,
        privateKey,
        hostKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGJ1dCB0aGlzIGlzIG5vdCB0aGUgYm94J3Mga2V5",
      }).pipe(Effect.result);
      expect(other._tag).toBe("Failure");
      if (other._tag === "Failure") expect(other.failure._tag).toBe("Sproutd.HostKeyMismatch");
    }).pipe(Effect.provide(services)),
  { tags: ["local", "provider:sproutd"], timeout: 60_000 },
);

it.live.skipIf(!box)(
  "never reads a file of the daemon's state folder as root, so a planted link leaks nothing",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const scratch = yield* fs.makeTempDirectory({ prefix: "sproutd-h1-" });
      const stateDir = path.join(scratch, "state");
      const secret = path.join(scratch, "root-only");
      const socket = path.join(scratch, "fake-admin.sock");
      const marker = `root-only-${Date.now()}`;
      const ssh = yield* openBoxSsh({
        host: "127.0.0.1",
        user: config.user,
        privateKey: yield* fs.readFileString(config.keyPath),
      });

      // A listener standing in for the daemon's socket: it records every
      // header it is sent, as a `sproutd` process pointing admin.path at its
      // own socket would.
      const seen: string[] = [];
      const server = http.createServer((request, response) => {
        seen.push(JSON.stringify(request.headers));
        response.setHeader("content-type", "application/json");
        response.end("[]");
      });
      yield* Effect.callback<void>((resume) => {
        server.listen(socket, () => resume(Effect.void));
      });

      const run = Effect.gen(function* () {
        // What a `sproutd` process can do in its own state folder: link the
        // token at a root-only file, and name its own socket.
        yield* ssh.exec(
          [
            `chmod 0755 '${scratch}'`,
            `chmod 0666 '${socket}'`,
            `sudo -n sh -c "umask 077; printf '%s\\n' '${marker}' > '${secret}'"`,
            `sudo -n install -d -m 0700 -o sproutd -g sproutd '${stateDir}'`,
            `sudo -n -u sproutd ln -s '${secret}' '${stateDir}/admin.token'`,
            `printf '%s' '${socket}' | sudo -n -u sproutd tee '${stateDir}/admin.path' >/dev/null`,
          ].join(" && "),
        );
        const result = yield* syncApps({
          ssh,
          appsDir: path.join(scratch, "apps"),
          releasesDir: path.join(scratch, "releases"),
          apps: [],
          removeMissing: false,
          host: "127.0.0.1",
          stateDir,
          timeoutMs: 3_000,
        }).pipe(Effect.result);
        // The call fails (sproutd cannot read the file), and the file never left the box.
        expect(result._tag).toBe("Failure");
        expect(seen.join("\n")).not.toContain(marker);
      });

      yield* run.pipe(
        Effect.ensuring(Effect.sync(() => server.close())),
        Effect.ensuring(ssh.exec(`sudo -n rm -rf '${scratch}'`).pipe(Effect.ignore)),
        Effect.ensuring(ssh.close),
      );
    }).pipe(Effect.provide(services)),
  { tags: ["local", "provider:sproutd"], timeout: 120_000 },
);
