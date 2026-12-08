/**
 * `Sproutd.Install` against a real box over SSH: the release is served from a
 * local HTTP server standing in for the GitHub release, the box is the machine
 * the suite runs on (a boat VM), and every check that the install leaves the
 * box as it should is made out of band, over a second SSH session.
 *
 * Requirements on the box (the suite is skipped when the key is unset, so it
 * stays green on a machine without one):
 *
 * ```sh
 * sudo apt-get install -y openssh-server curl
 * ssh-keygen -t ed25519 -N '' -f ~/.ssh/id_sproutd_install
 * cat ~/.ssh/id_sproutd_install.pub >> ~/.ssh/authorized_keys
 * # the stand-in release runs on bun, and systemd's PATH does not reach ~/.bun
 * sudo cp "$(command -v bun)" /usr/local/bin/bun
 * SPROUTD_INSTALL_TEST_KEY=~/.ssh/id_sproutd_install \
 *   pnpm test:integration test/Sproutd/Install.test.ts
 * ```
 *
 * `SPROUTD_INSTALL_TEST_HOST` (default `127.0.0.1`) and
 * `SPROUTD_INSTALL_TEST_USER` (default `user`) pick the box. The user must be
 * root or have passwordless `sudo`. The install creates a `sproutd` system
 * user, `/opt/sproutd`, `/srv/sproutd` and `/var/lib/sproutd`, and starts
 * `sproutd.service`; the suite removes all of it.
 */
import { createHash } from "node:crypto";
import { type SshClient, openSshClient } from "@alchemy.run/hetzner/Ssh";
import type { InstallProps } from "@alchemy.run/sproutd";
import * as Sproutd from "@alchemy.run/sproutd";
import * as Unit from "@alchemy.run/sproutd/internal/Unit";
import { describe, expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { ChildProcess } from "effect/process";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";

const HOST = process.env.SPROUTD_INSTALL_TEST_HOST ?? "127.0.0.1";
const USER = process.env.SPROUTD_INSTALL_TEST_USER ?? "user";
const KEY_PATH = process.env.SPROUTD_INSTALL_TEST_KEY;
const SKIP = KEY_PATH === undefined;

/** A port of its own, so a local sproutd or anything else on 8787 is left alone. */
const PORT = 18_787;

/** The release installed first, the one it is upgraded to, and one that crashes on start. */
const V1 = "2026.12.1";
const V2 = "2026.12.2";
const BROKEN = "2026.12.3";

const TAGS = ["local", "provider:sproutd"] as const;

const { test, beforeAll, afterAll } = Test.make({ providers: Sproutd.providers() });

/**
 * The stand-in release: a `sproutd` that runs `standin.ts` on bun, and that
 * script's `Bun.serve`, which answers `/ready` like sproutd does and appends a
 * line to the data directory on every start (so a restart is countable).
 */
const STANDIN_SH = `#!/usr/bin/env bash
exec bun "$(dirname "$0")/standin.ts" "$@"
`;

const STANDIN_TS = `import { appendFileSync } from "node:fs";

const argv = process.argv.slice(2);
let port = 8787;
let data = "/var/lib/sproutd";
let shutdown = 5000;
for (let i = 0; i < argv.length; i++) {
  const arg = argv[i];
  const next = argv[i + 1];
  if (arg === "-s" && next !== undefined && next.includes("=")) {
    port = Number(next.slice(next.indexOf("=") + 1).split(":").at(-1));
    i++;
  } else if (arg === "--listen" && next !== undefined) {
    port = Number(next.split(":").at(-1));
    i++;
  } else if (arg === "--data-dir" && next !== undefined) {
    data = next;
    i++;
  } else if (arg === "--shutdown-delay-ms" && next !== undefined) {
    shutdown = Number(next);
    i++;
  } else if (["--memory-mb", "--cpu-ms", "--wall-ms", "--reap-ms"].includes(arg)) {
    i++;
  }
}
try {
  appendFileSync(data + "/starts.log", new Date().toISOString() + " " + argv.join(" ") + "\\n");
} catch {}
Bun.serve({
  hostname: "0.0.0.0",
  port,
  fetch(request) {
    const route = new URL(request.url).pathname;
    if (route === "/ready") return new Response("ok");
    if (route === "/state") return Response.json({ port, data, shutdown, argv });
    return new Response("not found", { status: 404 });
  },
});
process.on("SIGTERM", () => setTimeout(() => process.exit(0), shutdown));
`;

/** The stand-in release, packed in a temp directory and served over HTTP. */
interface StandIn {
  /** The path the release server answers on. */
  readonly path: string;
  readonly bytes: Uint8Array<ArrayBufferLike>;
  readonly checksum: string;
}

/** Runs a command on this machine (the tarball is packed here). */
const run = (bin: string, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const child = yield* spawner.spawn(
      ChildProcess.make(bin, [...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe" }),
    );
    const [stdout, stderr, code] = yield* Effect.all(
      [
        child.stdout.pipe(Stream.decodeText, Stream.mkString),
        child.stderr.pipe(Stream.decodeText, Stream.mkString),
        child.exitCode,
      ],
      { concurrency: "unbounded" },
    );
    if (Number(code) !== 0) {
      return yield* Effect.fail(new Error(`${bin} exited ${code}: ${stderr}`));
    }
    return stdout;
  }).pipe(Effect.scoped);

/** A release that exits on start, as a bad build would. */
const BROKEN_SH = `#!/bin/sh
echo "this release is broken" >&2
exit 1
`;

/** Packs the stand-in release for `version` (or a broken one) and hashes it. */
const buildRelease = (input: { dir: string; version: string; broken?: boolean }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const stage = path.join(input.dir, `stage-${input.version}`);
    yield* fs.makeDirectory(stage, { recursive: true });
    yield* fs.writeFileString(
      path.join(stage, "sproutd"),
      input.broken === true ? BROKEN_SH : STANDIN_SH,
    );
    yield* fs.writeFileString(path.join(stage, "standin.ts"), STANDIN_TS);
    yield* fs.chmod(path.join(stage, "sproutd"), 0o755);
    const tarball = path.join(input.dir, `sproutd-${input.version}-linux-x64.tar.gz`);
    yield* run("tar", ["-czf", tarball, "-C", stage, "sproutd", "standin.ts"]);
    const bytes = yield* fs.readFile(tarball);
    const checksum = yield* Effect.sync(() => createHash("sha256").update(bytes).digest("hex"));
    return {
      path: `/sproutd-${input.version}-linux-x64.tar.gz`,
      bytes,
      checksum,
    } satisfies StandIn;
  });

/** What the suite shares: the SSH key, the packed releases and the server. */
interface Box {
  readonly key: string;
  readonly dir: string;
  readonly port: number;
  readonly releases: ReadonlyMap<string, StandIn>;
  readonly server: { stop(): void };
}

const box = beforeAll(
  Effect.gen(function* () {
    if (SKIP) return undefined;
    const fs = yield* FileSystem.FileSystem;
    const key = yield* fs.readFileString(KEY_PATH);
    const dir = yield* fs.makeTempDirectory({ prefix: "sproutd-install-test-" });
    const releases = new Map<string, StandIn>();
    for (const version of [V1, V2]) {
      releases.set(version, yield* buildRelease({ dir, version }));
    }
    releases.set(BROKEN, yield* buildRelease({ dir, version: BROKEN, broken: true }));
    const server = yield* Effect.sync(() =>
      Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(request) {
          const route = new URL(request.url).pathname;
          for (const release of releases.values()) {
            if (route === release.path) {
              return new Response(release.bytes as unknown as BodyInit);
            }
          }
          return new Response("not found", { status: 404 });
        },
      }),
    );
    return { key, dir, port: server.port ?? 0, releases, server } satisfies Box;
  }),
);

afterAll.skipIf(SKIP)(
  Effect.gen(function* () {
    const ctx = (yield* box) as Box | undefined;
    if (ctx === undefined) return;
    ctx.server.stop();
    const fs = yield* FileSystem.FileSystem;
    yield* fs.remove(ctx.dir, { recursive: true, force: true });
  }),
);

/** One SSH session per check, so nothing is shared between assertions. */
const withSsh = <A, E, R>(key: string, use: (ssh: SshClient) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const ssh = yield* openSshClient({ host: HOST, user: USER, privateKey: key });
    return yield* Effect.ensuring(use(ssh), ssh.close);
  });

const stdoutOf = (ssh: SshClient, command: string) =>
  ssh.exec(command).pipe(Effect.map((result) => result.stdout.trim()));

/** The `key=value` lines a script prints, as an object. */
const valuesOf = (stdout: string): Record<string, string> => {
  const values: Record<string, string> = {};
  for (const line of stdout.split("\n")) {
    const at = line.indexOf("=");
    if (at > 0) values[line.slice(0, at).trim()] = line.slice(at + 1).trim();
  }
  return values;
};

/** The box's state, as the install should have left it. */
const stateOf = (ssh: SshClient) =>
  stdoutOf(
    ssh,
    [
      `echo active=$(systemctl is-active sproutd.service 2>/dev/null || true)`,
      `echo active_at=$(systemctl show sproutd.service -p ActiveEnterTimestamp --value 2>/dev/null || true)`,
      `echo current=$(readlink /opt/sproutd/current 2>/dev/null || true)`,
      `echo unit_file=$([ -f /etc/systemd/system/sproutd.service ] && echo yes || echo no)`,
      `echo install=$([ -d /opt/sproutd ] && echo yes || echo no)`,
      `echo data=$([ -d /var/lib/sproutd ] && stat -c '%a %U' /var/lib/sproutd || echo no)`,
      `echo apps=$([ -d /srv/sproutd/apps ] && stat -c '%a %U' /srv/sproutd/apps || echo no)`,
      `echo releases=$([ -d /srv/sproutd/releases ] && stat -c '%a %U' /srv/sproutd/releases || echo no)`,
      `echo starts=$(sudo -n cat /var/lib/sproutd/starts.log 2>/dev/null | wc -l | tr -d ' ')`,
      `echo ready=$(curl -fsS --max-time 2 http://127.0.0.1:${PORT}/ready 2>/dev/null || echo no)`,
    ].join("\n"),
  ).pipe(Effect.map(valuesOf));

const unitOf = (ssh: SshClient) => stdoutOf(ssh, "cat /etc/systemd/system/sproutd.service");

/** Removes an install from a previous run, so each test starts from a clean box. */
const cleanBox = (ssh: SshClient) =>
  ssh.exec(Unit.deleteScript({ retainData: false, sudo: true })).pipe(Effect.asVoid);

const props = (ctx: Box, overrides: Partial<InstallProps> = {}): InstallProps => ({
  host: HOST,
  user: USER,
  privateKey: Redacted.make(ctx.key),
  version: V1,
  checksum: ctx.releases.get(V1)!.checksum,
  source: `http://127.0.0.1:${ctx.port}${ctx.releases.get(V1)!.path}`,
  listen: `*:${PORT}`,
  shutdownDelayMs: 200,
  ...overrides,
});

/** The props of `version`, for the upgrade test. */
const propsOf = (ctx: Box, version: string, overrides: Partial<InstallProps> = {}) =>
  props(ctx, {
    version,
    checksum: ctx.releases.get(version)!.checksum,
    source: `http://127.0.0.1:${ctx.port}${ctx.releases.get(version)!.path}`,
    ...overrides,
  });

/** One `Sproutd.Install` in a stack, as a pool declares it. */
const install = (installProps: InstallProps) =>
  Effect.gen(function* () {
    return { install: yield* Sproutd.Install("Box", installProps) };
  });

/** Assert a deploy failed with the typed error whose tag is `tag`. */
const expectFailure = (exit: Exit.Exit<unknown, unknown>, tag: string) => {
  expect(Exit.isFailure(exit)).toBe(true);
  let error: { _tag?: string; message?: string } | undefined;
  try {
    error = Exit.isFailure(exit)
      ? (Cause.squash(exit.cause) as { _tag?: string; message?: string })
      : undefined;
  } catch {
    error = undefined;
  }
  expect(`${error?._tag ?? "no tag"}: ${error?.message ?? String(error)}`).toContain(tag);
};

/** The unit text and the settings it is written from, without a box. */
describe("Sproutd.Install unit", { tags: ["unit", "provider:sproutd"] }, () => {
  test(
    "renders a unit with no flags when nothing optional is set",
    Effect.sync(() => {
      const unit = Unit.renderUnit({
        version: V1,
        listen: "*:8787",
        extraPorts: [],
      });
      expect(unit).toContain(
        "ExecStart=/opt/sproutd/current/sproutd serve /srv/sproutd/apps --data-dir /var/lib/sproutd -s http=*:8787",
      );
      expect(unit).toContain("User=sproutd");
      expect(unit).toContain("Restart=on-failure");
      // sproutd's default 5 s shutdown delay + the 10 s drain + 5 s.
      expect(unit).toContain("TimeoutStopSec=20s");
      expect(unit).not.toContain("--memory-mb");
      expect(unit).not.toContain("--experimental");
    }),
    { timeout: 30_000 },
  );

  test(
    "passes every limit and the shutdown delay, and sizes the stop timeout from them",
    Effect.sync(() => {
      const unit = Unit.renderUnit({
        version: V1,
        listen: "192.0.2.10:9000",
        extraPorts: [20_000, 20_001],
        memoryMb: 64,
        cpuMs: 50,
        wallMs: 5000,
        reapMs: 60_000,
        shutdownDelayMs: 15_000,
        experimental: true,
      });
      expect(unit).toContain("-s http=192.0.2.10:9000");
      expect(unit).toContain("--memory-mb 64");
      expect(unit).toContain("--cpu-ms 50");
      expect(unit).toContain("--wall-ms 5000");
      expect(unit).toContain("--reap-ms 60000");
      expect(unit).toContain("--shutdown-delay-ms 15000");
      expect(unit).toContain("--experimental");
      expect(unit).toContain("20000 20001");
      // 15 s shutdown delay + the 10 s drain + 5 s.
      expect(unit).toContain("TimeoutStopSec=30s");
      expect(Unit.listenPort("192.0.2.10:9000")).toEqual(9000);
      expect(Unit.probeHost("*:8787")).toEqual("127.0.0.1");
      expect(Unit.probeHost("192.0.2.10:9000")).toEqual("192.0.2.10");
    }),
    { timeout: 30_000 },
  );

  test(
    "confines the daemon for a box that is not ours, with no capability above port 1023",
    Effect.sync(() => {
      const unit = Unit.renderUnit({ version: V1, listen: "*:8787", extraPorts: [] });
      for (const line of [
        "NoNewPrivileges=yes",
        "ProtectSystem=strict",
        "ReadWritePaths=/var/lib/sproutd",
        "ProtectHome=yes",
        "PrivateTmp=yes",
        "PrivateDevices=yes",
        "ProtectKernelTunables=yes",
        "ProtectKernelModules=yes",
        "ProtectKernelLogs=yes",
        "ProtectControlGroups=yes",
        "RestrictSUIDSGID=yes",
        "LockPersonality=yes",
        "SystemCallArchitectures=native",
        "MemoryDenyWriteExecute=yes",
      ]) {
        expect(unit).toContain(line);
      }
      expect(unit).toContain("CapabilityBoundingSet=\n");
      expect(unit).toContain("AmbientCapabilities=\n");
      const low = Unit.renderUnit({ version: V1, listen: "*:80", extraPorts: [] });
      expect(low).toContain("CapabilityBoundingSet=CAP_NET_BIND_SERVICE");
      expect(low).toContain("AmbientCapabilities=CAP_NET_BIND_SERVICE");
    }),
    { timeout: 30_000 },
  );

  test(
    "keeps the apps folders root's and claims the box for one pool",
    Effect.sync(() => {
      const script = Unit.installScript({
        version: V1,
        tarball: "",
        checksum: "0".repeat(64),
        unit: "[Unit]\n",
        probeHost: "127.0.0.1",
        port: 8787,
        sudo: false,
        owner: "app/dev/PoolInstall",
      });
      expect(script).toContain(
        "install -d -m 0755 -o root -g sproutd /srv/sproutd/apps /srv/sproutd/releases",
      );
      expect(script).not.toContain("-o sproutd -g sproutd /srv/sproutd/apps");
      expect(script).toContain("owner='app/dev/PoolInstall'");
      expect(script).toContain("owner_conflict=");
      // The claim is checked under the install's flock, before anything is written.
      expect(script.indexOf("flock -w 300 9")).toBeLessThan(script.indexOf("owner_conflict="));
      expect(script.indexOf("owner_conflict=")).toBeLessThan(script.indexOf("tar --no-same-owner"));
      const foreign = Unit.deleteScript({
        retainData: true,
        sudo: false,
        owner: "app/dev/PoolInstall",
      });
      expect(foreign.indexOf("foreign=")).toBeLessThan(foreign.indexOf("systemctl stop"));
      expect(Unit.deleteScript({ retainData: true, sudo: false })).not.toContain("foreign=");
    }),
    { timeout: 30_000 },
  );

  test(
    "refuses a listen address that is not one, so nothing reaches a shell or the unit",
    Effect.sync(() => {
      for (const ok of ["8787", "*:8787", "127.0.0.1:9000", "[::1]:9000", "box.example:443"]) {
        expect(Unit.invalidListen(ok)).toBeUndefined();
      }
      for (const bad of [
        "$(touch /tmp/rv-pwned):8787",
        "127.0.0.1:8787\nSPROUTD_UNIT\ntouch /tmp/rv-heredoc-pwned",
        "*:0",
        "*:65536",
        "host name:80",
      ]) {
        expect(Unit.invalidListen(bad)).toBeDefined();
      }
      expect(Unit.invalidCount("limits.memoryMb", "64")).toBeDefined();
      expect(Unit.invalidCount("limits.memoryMb", 64)).toBeUndefined();
    }),
    { timeout: 30_000 },
  );
});

describe("Sproutd.Install validation", { tags: ["local", "provider:sproutd"] }, () => {
  test.provider(
    "refuses a version named like an Object property with a ChecksumError, not a TypeError",
    (stack) =>
      Effect.gen(function* () {
        yield* stack.destroy();
        const exit = yield* stack
          .deploy(
            install({
              host: "192.0.2.1",
              privateKey: Redacted.make("unused"),
              version: "constructor",
            }),
          )
          .pipe(Effect.exit);
        expectFailure(exit, "Sproutd.ChecksumError");
        yield* stack.destroy();
      }),
    { timeout: 60_000 },
  );

  test.provider(
    "refuses a listen address that would reach a shell, before connecting",
    (stack) =>
      Effect.gen(function* () {
        yield* stack.destroy();
        const exit = yield* stack
          .deploy(
            install({
              host: "192.0.2.1",
              privateKey: Redacted.make("unused"),
              version: V1,
              checksum: "0".repeat(64),
              listen: "$(touch /tmp/rv-pwned):8787",
            }),
          )
          .pipe(Effect.exit);
        expectFailure(exit, "Sproutd.InstallFailed");
        yield* stack.destroy();
      }),
    { timeout: 60_000 },
  );
});

describe.sequential("Sproutd.Install over SSH", { tags: TAGS }, () => {
  test.provider.skipIf(SKIP)(
    "installs sproutd and leaves it alone when nothing on the box changed",
    (stack) =>
      Effect.gen(function* () {
        const ctx = (yield* box) as Box;
        yield* stack.destroy();
        yield* withSsh(ctx.key, cleanBox);

        const first = yield* stack.deploy(install(props(ctx)));
        expect(first.install.version).toEqual(V1);
        expect(first.install.unitName).toEqual("sproutd.service");
        expect(first.install.appsDir).toEqual("/srv/sproutd/apps");
        expect(first.install.dataDir).toEqual("/var/lib/sproutd");

        const installed = yield* withSsh(ctx.key, stateOf);
        expect(installed.active).toEqual("active");
        expect(installed.current).toEqual(`/opt/sproutd/${V1}`);
        // Root writes both folders, so they are root's: the daemon only reads them.
        expect(installed.apps).toEqual("755 root");
        expect(installed.releases).toEqual("755 root");
        expect(installed.data).toEqual("700 sproutd");
        expect(installed.ready).toEqual("ok");
        expect(installed.starts).toEqual("1");
        const unit = yield* withSsh(ctx.key, unitOf);
        expect(unit).toContain("User=sproutd");
        expect(unit).toContain(`-s http=*:${PORT}`);
        expect(unit).toContain("--shutdown-delay-ms 200");
        // 0.2 s shutdown delay + the 10 s drain + 5 s, rounded up.
        expect(unit).toContain("TimeoutStopSec=16s");

        // An update that changes nothing on the box still reconciles: the
        // service must not restart, so its start time and start count stay put.
        const second = yield* stack.deploy(install(props(ctx, { retainData: false })));
        expect(second.install.version).toEqual(V1);
        const again = yield* withSsh(ctx.key, stateOf);
        expect(again.active_at).toEqual(installed.active_at);
        expect(again.starts).toEqual("1");
        expect(again.current).toEqual(`/opt/sproutd/${V1}`);
        expect(again.ready).toEqual("ok");

        yield* stack.destroy();
        const gone = yield* withSsh(ctx.key, stateOf);
        expect(gone.active).not.toEqual("active");
        expect(gone.unit_file).toEqual("no");
        expect(gone.install).toEqual("no");
        expect(gone.apps).toEqual("no");
        expect(gone.releases).toEqual("no");
        // `retainData: false` on the props that were deleted: the data goes too.
        expect(gone.data).toEqual("no");
      }),
    { tags: TAGS, timeout: 240_000 },
  );

  test.provider.skipIf(SKIP)(
    "switches to a new version with one restart and keeps the old one for a rollback",
    (stack) =>
      Effect.gen(function* () {
        const ctx = (yield* box) as Box;
        yield* stack.destroy();
        yield* withSsh(ctx.key, cleanBox);

        yield* stack.deploy(install(props(ctx)));
        const before = yield* withSsh(ctx.key, stateOf);
        expect(before.current).toEqual(`/opt/sproutd/${V1}`);
        expect(before.starts).toEqual("1");

        const upgraded = yield* stack.deploy(install(propsOf(ctx, V2)));
        expect(upgraded.install.version).toEqual(V2);
        const after = yield* withSsh(ctx.key, stateOf);
        expect(after.current).toEqual(`/opt/sproutd/${V2}`);
        // One start per version: exactly one restart, not more.
        expect(after.starts).toEqual("2");
        expect(after.active_at.length).toBeGreaterThan(0);
        expect(after.active_at).not.toEqual(before.active_at);
        expect(after.ready).toEqual("ok");
        const dirs = yield* withSsh(ctx.key, (ssh) => stdoutOf(ssh, "ls -1 /opt/sproutd"));
        expect(dirs).toContain(V1);
        expect(dirs).toContain(V2);

        // Another reconcile of the same version, with a prop that leaves the
        // unit text alone: nothing to unpack, no restart.
        yield* stack.deploy(install(propsOf(ctx, V2, { retainData: false })));
        const steady = yield* withSsh(ctx.key, stateOf);
        expect(steady.starts).toEqual("2");

        yield* stack.destroy();
      }),
    { tags: TAGS, timeout: 240_000 },
  );

  test.provider.skipIf(SKIP)(
    "refuses a tarball that is not the pinned release, before writing anything",
    (stack) =>
      Effect.gen(function* () {
        const ctx = (yield* box) as Box;
        yield* stack.destroy();
        yield* withSsh(ctx.key, cleanBox);

        const exit = yield* stack
          .deploy(install(props(ctx, { checksum: "0".repeat(64) })))
          .pipe(Effect.exit);
        expectFailure(exit, "Sproutd.ChecksumError");

        const untouched = yield* withSsh(ctx.key, stateOf);
        expect(untouched.install).toEqual("no");
        expect(untouched.unit_file).toEqual("no");
        expect(untouched.active).not.toEqual("active");
      }),
    { tags: TAGS, timeout: 240_000 },
  );

  test.provider.skipIf(SKIP)(
    "keeps the apps' data on delete unless retainData is false",
    (stack) =>
      Effect.gen(function* () {
        const ctx = (yield* box) as Box;
        yield* stack.destroy();
        yield* withSsh(ctx.key, cleanBox);

        yield* stack.deploy(install(props(ctx)));
        yield* stack.destroy();
        const kept = yield* withSsh(ctx.key, (ssh) =>
          stdoutOf(ssh, "sudo -n test -f /var/lib/sproutd/starts.log && echo kept || echo gone"),
        );
        expect(kept).toEqual("kept");

        yield* stack.deploy(install(props(ctx, { retainData: false })));
        yield* stack.destroy();
        const removed = yield* withSsh(ctx.key, stateOf);
        expect(removed.data).toEqual("no");
        expect(removed.install).toEqual("no");
      }),
    { tags: TAGS, timeout: 240_000 },
  );

  test.provider.skipIf(SKIP)(
    "deletes an install twice and a half-removed install without an error",
    (stack) =>
      Effect.gen(function* () {
        const ctx = (yield* box) as Box;
        yield* stack.destroy();
        yield* withSsh(ctx.key, cleanBox);

        yield* stack.deploy(install(props(ctx)));
        yield* stack.destroy();
        const gone = yield* withSsh(ctx.key, stateOf);
        expect(gone.install).toEqual("no");

        // The same delete, on a box that has nothing left, twice.
        yield* withSsh(ctx.key, (ssh) =>
          ssh.exec(Unit.deleteScript({ retainData: true, sudo: true })).pipe(Effect.asVoid),
        );
        yield* withSsh(ctx.key, (ssh) =>
          ssh.exec(Unit.deleteScript({ retainData: true, sudo: true })).pipe(Effect.asVoid),
        );

        // A unit file that is already gone while the rest of the install is
        // still there: the delete still removes what is left.
        yield* stack.deploy(install(props(ctx)));
        yield* withSsh(ctx.key, (ssh) =>
          ssh.exec("sudo -n rm -f /etc/systemd/system/sproutd.service").pipe(Effect.asVoid),
        );
        yield* stack.destroy();
        const half = yield* withSsh(ctx.key, stateOf);
        expect(half.install).toEqual("no");
        expect(half.apps).toEqual("no");
      }),
    { tags: TAGS, timeout: 240_000 },
  );

  test.provider.skipIf(SKIP)(
    "refuses a box that is not Linux x86_64",
    (stack) =>
      Effect.gen(function* () {
        const ctx = (yield* box) as Box;
        yield* stack.destroy();
        const wrapper = "/usr/local/bin/uname";
        const marker = "/tmp/sproutd-install-test-arch";
        yield* withSsh(ctx.key, (ssh) =>
          Effect.gen(function* () {
            yield* cleanBox(ssh);
            // `/usr/local/bin` is ahead of `/usr/bin` on an sshd session's PATH.
            yield* ssh.exec(
              [
                `sudo -n tee ${wrapper} >/dev/null <<'SH'`,
                "#!/bin/sh",
                `if [ -f ${marker} ]; then cat ${marker}; exit 0; fi`,
                'exec /usr/bin/uname "$@"',
                "SH",
                `sudo -n chmod 0755 ${wrapper}`,
                `printf 'Linux aarch64\\n' | sudo -n tee ${marker} >/dev/null`,
              ].join("\n"),
            );
          }),
        );
        yield* Effect.gen(function* () {
          const exit = yield* stack.deploy(install(props(ctx))).pipe(Effect.exit);
          expectFailure(exit, "Sproutd.UnsupportedBox");
          const untouched = yield* withSsh(ctx.key, stateOf);
          expect(untouched.install).toEqual("no");
          expect(untouched.unit_file).toEqual("no");
        }).pipe(
          // Put the real `uname` back even when an assertion fails.
          Effect.ensuring(
            withSsh(ctx.key, (ssh) =>
              ssh.exec(`sudo -n rm -f ${marker} ${wrapper}`).pipe(Effect.ignore),
            ).pipe(Effect.ignore),
          ),
        );
      }),
    { tags: TAGS, timeout: 240_000 },
  );

  test.provider.skipIf(SKIP)(
    "rolls a release that never answers /ready back, and the next deploy fixes it forward",
    (stack) =>
      Effect.gen(function* () {
        const ctx = (yield* box) as Box;
        yield* stack.destroy();
        yield* withSsh(ctx.key, cleanBox);

        yield* stack.deploy(install(props(ctx)));

        // A release that crashes on start: the deploy fails, says it rolled
        // back, and the last good release serves again.
        const exit = yield* stack.deploy(install(propsOf(ctx, BROKEN))).pipe(Effect.exit);
        expectFailure(exit, "Sproutd.InstallFailed");
        const failure = Exit.isFailure(exit)
          ? (Cause.squash(exit.cause) as { rolledBackTo?: string; message?: string })
          : undefined;
        expect(failure?.rolledBackTo).toEqual(V1);
        expect(failure?.message ?? "").toContain(`Rolled back to sproutd ${V1}`);
        const rolled = yield* withSsh(ctx.key, stateOf);
        expect(rolled.current).toEqual(`/opt/sproutd/${V1}`);
        expect(rolled.active).toEqual("active");
        expect(rolled.ready).toEqual("ok");

        // Fix forward: the start limit the crash loop hit does not block the
        // next release, and the last good one is not pruned before it passes.
        yield* stack.deploy(install(propsOf(ctx, V2)));
        const fixed = yield* withSsh(ctx.key, stateOf);
        expect(fixed.current).toEqual(`/opt/sproutd/${V2}`);
        expect(fixed.ready).toEqual("ok");
        const dirs = yield* withSsh(ctx.key, (ssh) => stdoutOf(ssh, "ls -1 /opt/sproutd"));
        expect(dirs).toContain(V1);
        expect(dirs).toContain(V2);
        expect(dirs).not.toContain(BROKEN);

        yield* stack.destroy();
      }),
    { tags: TAGS, timeout: 300_000 },
  );

  test.provider.skipIf(SKIP)(
    "refuses a box another pool claims, and leaves it alone on delete",
    (stack) =>
      Effect.gen(function* () {
        const ctx = (yield* box) as Box;
        yield* stack.destroy();
        yield* withSsh(ctx.key, cleanBox);

        const first = yield* stack.deploy(install(props(ctx)));
        expect(first.install.owner).toContain("/Box");
        const claimed = yield* withSsh(ctx.key, (ssh) => stdoutOf(ssh, "cat /opt/sproutd/.owner"));
        expect(claimed).toEqual(first.install.owner);

        // Another pool claims the box: this one's deploy is refused, and its
        // delete leaves the box as it is.
        yield* withSsh(ctx.key, (ssh) =>
          ssh
            .exec("printf 'other-stack/prod/Pool\\n' | sudo -n tee /opt/sproutd/.owner >/dev/null")
            .pipe(Effect.asVoid),
        );
        const exit = yield* stack
          .deploy(install(props(ctx, { shutdownDelayMs: 300 })))
          .pipe(Effect.exit);
        expectFailure(exit, "Sproutd.BoxClaimed");
        yield* stack.destroy();
        const kept = yield* withSsh(ctx.key, stateOf);
        expect(kept.install).toEqual("yes");
        expect(kept.active).toEqual("active");
        yield* withSsh(ctx.key, cleanBox);
      }),
    { tags: TAGS, timeout: 240_000 },
  );

  test.provider.skipIf(SKIP)(
    "goes back to the previous release when a new version's apps fail, then resumes it",
    (stack) =>
      Effect.gen(function* () {
        const ctx = (yield* box) as Box;
        yield* stack.destroy();
        yield* withSsh(ctx.key, cleanBox);
        yield* stack.deploy(install(props(ctx)));
        yield* stack.deploy(install(propsOf(ctx, V2)));

        // What Sproutd.Apps runs when the apps compiled for V2 fail to deploy.
        const reverted = yield* withSsh(ctx.key, (ssh) =>
          stdoutOf(ssh, Unit.revertScript({ from: V2, to: V1, sudo: true })),
        );
        expect(reverted).toContain(`reverted=${V1}`);
        const back = yield* withSsh(ctx.key, stateOf);
        expect(back.current).toEqual(`/opt/sproutd/${V1}`);
        expect(back.ready).toEqual("ok");
        const pending = yield* withSsh(ctx.key, (ssh) =>
          stdoutOf(ssh, "cat /opt/sproutd/.pending"),
        );
        expect(pending).toEqual(`/opt/sproutd/${V2}`);
        // A revert of a box that no longer runs V2 does nothing.
        const skipped = yield* withSsh(ctx.key, (ssh) =>
          stdoutOf(ssh, Unit.revertScript({ from: V2, to: V1, sudo: true })),
        );
        expect(skipped).toContain("revert=skipped");

        // The next deploy of the apps switches to V2 again.
        const resumed = yield* withSsh(ctx.key, (ssh) =>
          stdoutOf(ssh, Unit.resumeScript({ version: V2, sudo: true })),
        );
        expect(resumed).toContain(`resumed=${V2}`);
        const again = yield* withSsh(ctx.key, stateOf);
        expect(again.current).toEqual(`/opt/sproutd/${V2}`);
        expect(again.ready).toEqual("ok");
        const none = yield* withSsh(ctx.key, (ssh) =>
          stdoutOf(ssh, Unit.resumeScript({ version: V2, sudo: true })),
        );
        expect(none).toContain("resume=none");
        // And back once more: the previous good release is V1 again.
        const twice = yield* withSsh(ctx.key, (ssh) =>
          stdoutOf(ssh, Unit.revertScript({ from: V2, to: V1, sudo: true })),
        );
        expect(twice).toContain(`reverted=${V1}`);

        yield* stack.destroy();
      }),
    { tags: TAGS, timeout: 300_000 },
  );

  test.provider.skipIf(SKIP)(
    "pins the host key on first contact and refuses a box that presents another",
    (stack) =>
      Effect.gen(function* () {
        const ctx = (yield* box) as Box;
        yield* stack.destroy();
        yield* withSsh(ctx.key, cleanBox);

        const first = yield* stack.deploy(install(props(ctx)));
        const boxKeys = yield* withSsh(ctx.key, (ssh) =>
          stdoutOf(ssh, "cat /etc/ssh/ssh_host_*_key.pub"),
        );
        expect(first.install.hostKey.length).toBeGreaterThan(0);
        expect(boxKeys).toContain(first.install.hostKey);

        // A key that is not the box's: the deploy is refused before anything runs.
        const other =
          "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGJ1dCB0aGlzIGlzIG5vdCB0aGUgYm94J3Mga2V5";
        const exit = yield* stack
          .deploy(install(props(ctx, { hostKey: other, retainData: false })))
          .pipe(Effect.exit);
        expectFailure(exit, "Sproutd.HostKeyMismatch");

        yield* stack.deploy(install(props(ctx, { hostKey: first.install.hostKey })));
        yield* stack.destroy();
      }),
    { tags: TAGS, timeout: 240_000 },
  );
});
