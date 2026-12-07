import * as NodeChildProcess from "node:child_process";
import { readFileSync } from "node:fs";
import * as Sproutd from "@alchemy.run/sproutd";
import {
  admits,
  firewallRules,
  portOutsideFirewall,
  WORKER_PORTS,
} from "@alchemy.run/sproutd/internal/Firewall";
import { PORT_BASE, PORT_RANGE } from "@alchemy.run/sproutd/internal/Naming";
/**
 * The sproutd pool Layers (`SproutdHetzner.Server`, `SproutdSsh.Host`).
 *
 * The unit cases check what the pool decides without a box: the Firewall it
 * puts in front of a Hetzner Server, the ports it accepts, the install it
 * declares, and the options it refuses.
 *
 * The box case deploys the fixture stack (`fixtures/pool`: the rooms
 * example's Effect Worker and Durable Object, and a plain Worker) to a real
 * Linux box over SSH, checks the apps answer, redeploys a change, and
 * destroys the stack. It is off unless `SPROUTD_POOL_KEY` names the private
 * key of the box's SSH user; it also applies a D1 migration and, on the
 * redeploy, a second one; the box is described by the environment
 * `fixtures/pool/box.ts` reads (`SPROUTD_POOL_HOST`, `_USER`, `_VERSION`,
 * `_RELEASE`, `_RELEASE_SHA256`, `_KIT`, `_KIT_SHA256`). The suite runs on
 * the box itself (a boat VM): until sproutd listens on each Worker's own
 * port, the apps are reached on sproutd's hostname listener as
 * `<name>.localhost`.
 */
import { installProps, refuseUnsupported } from "@alchemy.run/sproutd/internal/PoolHost";
import { describe, expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Workerd from "@alchemy.run/workerd";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";

const TAGS = ["unit", "provider:sproutd"] as const;

const { test } = Test.make({
  providers: Layer.mergeAll(Workerd.providers(), Sproutd.providers()),
});

describe("sproutd pool Firewall", () => {
  test(
    "opens SSH, the Workers' port range and the hostname listener, and nothing else",
    Effect.gen(function* () {
      const rules = firewallRules({});
      expect(rules.map((rule) => rule.port)).toEqual([
        "22",
        `${PORT_BASE}-${PORT_BASE + PORT_RANGE - 1}`,
        "8787",
      ]);
      expect(rules.every((rule) => rule.direction === "in" && rule.protocol === "tcp")).toBe(true);
      // Every port the pool can give a Worker is admitted.
      expect(admits(rules, WORKER_PORTS.first)).toBe(true);
      expect(admits(rules, WORKER_PORTS.last)).toBe(true);
      // Ports the workerd pool opens and this one does not.
      for (const port of [80, 443, 8080, 9000, PORT_BASE - 1, PORT_BASE + PORT_RANGE]) {
        expect(admits(rules, port)).toBe(false);
      }
      // Far under Hetzner's 50 rules per Firewall.
      expect(rules.length).toBeLessThan(50);
    }),
    { tags: TAGS },
  );

  test(
    "limits SSH to sshFrom when it is given",
    Effect.gen(function* () {
      const rules = firewallRules({ sshFrom: ["198.51.100.7/32"] });
      expect(rules[0]!.sourceIps).toEqual(["198.51.100.7/32"]);
      expect(admits(rules, 22)).toBe(false);
      // An empty list is not "nobody": SSH is how the pool deploys.
      expect(firewallRules({ sshFrom: [] })[0]!.sourceIps).toEqual(["0.0.0.0/0", "::/0"]);
    }),
    { tags: TAGS },
  );

  test(
    "refuses a Worker port outside the range the Firewall opens",
    Effect.gen(function* () {
      expect(portOutsideFirewall(WORKER_PORTS.first)).toBeUndefined();
      expect(portOutsideFirewall(WORKER_PORTS.last)).toBeUndefined();
      expect(portOutsideFirewall(8080)).toContain(`${WORKER_PORTS.first}-${WORKER_PORTS.last}`);
    }),
    { tags: TAGS },
  );
});

describe("sproutd pool settings", () => {
  test(
    "declare the install from the pool's settings",
    Effect.gen(function* () {
      expect(installProps({}, { user: "root" })).toEqual({
        user: "root",
        version: "2026.12.22",
      });
      expect(
        installProps(
          {
            version: "2026.12.30",
            memoryMb: 128,
            reapMs: 5000,
            stopTimeout: 3,
            retainData: false,
            release: { source: "http://127.0.0.1:9/sproutd.tar.gz", checksum: "ab" },
          },
          { user: "deploy" },
        ),
      ).toEqual({
        user: "deploy",
        version: "2026.12.30",
        source: "http://127.0.0.1:9/sproutd.tar.gz",
        checksum: "ab",
        limits: { memoryMb: 128, cpuMs: undefined, wallMs: undefined, reapMs: 5000 },
        shutdownDelayMs: 3000,
        retainData: false,
      });
    }),
    { tags: TAGS },
  );

  test(
    "refuse more than one box and TLS",
    Effect.gen(function* () {
      const replicas = yield* Effect.exit(refuseUnsupported("Default", { replicas: 3 }));
      expect(Exit.isFailure(replicas)).toBe(true);
      expect(JSON.stringify(replicas)).toContain("Sproutd.PoolOptionRefused");
      const tls = yield* Effect.exit(refuseUnsupported("Default", { tls: {} }));
      expect(JSON.stringify(tls)).toContain("tls");
      expect(
        Exit.isSuccess(yield* Effect.exit(refuseUnsupported("Default", { replicas: 1 }))),
      ).toBe(true);
    }),
    { tags: TAGS },
  );
});

// --- The box: a real deploy over SSH ------------------------------------------

/** The apps' names: `${stack}-${stage}-${id}`, lowercased. */
const API = "sproutdpool-pool-api";
const HELLO = "sproutdpool-pool-hello";
const CATALOG = "sproutdpool-pool-catalog";

const BOX = process.env.SPROUTD_POOL_KEY !== undefined;
const FIXTURE = `${import.meta.dirname}/fixtures/pool/stack.ts`;
const INTEGRATION = `${import.meta.dirname}/../..`;

/** Run the alchemy CLI on the fixture stack, as a user would. */
const alchemy = (command: "deploy" | "destroy", env: Record<string, string> = {}) =>
  Effect.sync(() =>
    NodeChildProcess.spawnSync(
      "pnpm",
      ["exec", "alchemy", command, FIXTURE, "--stage", "pool", "--yes"],
      { cwd: INTEGRATION, env: { ...process.env, CI: "1", ...env }, encoding: "utf8" },
    ),
  );

/** `curl` an app on sproutd's hostname listener on this box. */
const curl = (name: string, path: string, args: string[] = []) =>
  Effect.sync(
    () =>
      NodeChildProcess.spawnSync(
        "curl",
        [
          "-s",
          "-o",
          "-",
          "-w",
          "\n%{http_code}",
          "-H",
          `host: ${name}.localhost`,
          ...args,
          `http://127.0.0.1:8787${path}`,
        ],
        { encoding: "utf8" },
      ).stdout,
  );

/** Replace the box's SSH host keys, keeping the old ones to put back. */
const ROTATE_HOST_KEYS = [
  "set -eu",
  "sudo -n mkdir -p /var/tmp/sproutd-hostkeys",
  "sudo -n cp -p /etc/ssh/ssh_host_* /var/tmp/sproutd-hostkeys/",
  "sudo -n rm -f /etc/ssh/ssh_host_*",
  "sudo -n ssh-keygen -A >/dev/null",
  "sudo -n systemctl restart ssh",
  "sleep 2",
].join("\n");

/** Put the box's own SSH host keys back. */
const RESTORE_HOST_KEYS = [
  "set -eu",
  "sudo -n sh -c 'rm -f /etc/ssh/ssh_host_* && cp -p /var/tmp/sproutd-hostkeys/ssh_host_* /etc/ssh/ && rm -rf /var/tmp/sproutd-hostkeys'",
  "sudo -n systemctl restart ssh",
  "sleep 2",
].join("\n");

/** Request an app in a loop on this box, counting answers that are not 200. */
const startLoad = (name: string) => {
  const dir = NodeChildProcess.spawnSync("mktemp", ["-d"], { encoding: "utf8" }).stdout.trim();
  const file = `${dir}/counts`;
  const loop = [
    "ok=0; failed=0",
    "while :; do",
    `  c=$(curl -s -o /dev/null -m 5 -w '%{http_code}' -H 'host: ${name}.localhost' http://127.0.0.1:8787/ || true)`,
    '  if [ "$c" = 200 ]; then ok=$((ok+1)); else failed=$((failed+1)); fi',
    `  echo "$ok $failed" > ${file}`,
    "  sleep 0.05",
    "done",
  ].join("\n");
  const child = NodeChildProcess.spawn("sh", ["-c", loop], { stdio: "ignore" });
  return {
    stop: () => {
      child.kill();
      const [ok, failed] = (readFileSync(file, "utf8").trim() || "0 0").split(" ").map(Number);
      return { ok: ok!, failed: failed! };
    },
  };
};

describe.sequential("sproutd pool on a box over SSH", () => {
  test.skipIf(!BOX)(
    "deploys the rooms example and a plain Worker, redeploys, and destroys",
    Effect.gen(function* () {
      const first = yield* alchemy("deploy");
      expect(first.status, first.stderr.slice(-2000)).toBe(0);

      // The apps are compiled modules, served by the daemon under the unit's confinement.
      const unit = NodeChildProcess.spawnSync("systemctl", ["cat", "sproutd"], {
        encoding: "utf8",
      }).stdout;
      for (const line of [
        "User=sproutd",
        "NoNewPrivileges=yes",
        "ProtectSystem=strict",
        "ProtectHome=yes",
        "PrivateTmp=yes",
        "PrivateDevices=yes",
      ]) {
        expect(unit, line).toContain(line);
      }
      const hello = yield* curl(HELLO, "/");
      expect(hello).toBe("hello from sproutd\n\n200");
      const posted = yield* curl(API, "/rooms/a6?author=pool", [
        "-X",
        "POST",
        "--data-binary",
        "hi",
      ]);
      const history = yield* curl(API, "/rooms/a6");
      expect(history.endsWith("\n200"), `${posted} / ${history}`).toBe(true);
      expect(history).toContain('"text":"hi"');

      // The D1 migrations baked into the bundle run once, on first use.
      expect(yield* curl(CATALOG, "/tables")).toBe('["d1_migrations","items"]\n200');
      expect(yield* curl(CATALOG, "/add")).toBe("added\n200");
      expect(yield* curl(CATALOG, "/items")).toBe('{"items":1}\n200');
      expect(yield* curl(CATALOG, "/history")).toBe('["0001_items.sql"]\n200');

      // A change to one Worker redeploys it while the other keeps serving,
      // and a request loop against it sees no failed request meanwhile.
      const load = startLoad(HELLO);
      const second = yield* alchemy("deploy", {
        SPROUTD_POOL_GREETING: "hej",
        SPROUTD_POOL_MIGRATIONS: "v2",
      });
      const counts = load.stop();
      yield* Effect.log(`load during the redeploy: ${counts.ok} ok, ${counts.failed} failed`);
      expect(second.status, second.stderr.slice(-2000)).toBe(0);
      expect(counts.ok, `the load loop ran: ${counts.ok}/${counts.failed}`).toBeGreaterThan(20);
      expect(counts.failed, `failed requests during the redeploy: ${counts.failed}`).toBe(0);
      expect(yield* curl(HELLO, "/")).toBe("hej from sproutd\n\n200");
      expect(yield* curl(API, "/rooms/a6")).toContain('"text":"hi"');
      // Only the new migration ran: the first one, and the row, are untouched.
      expect(yield* curl(CATALOG, "/tables")).toBe('["d1_migrations","items","tags"]\n200');
      expect(yield* curl(CATALOG, "/items")).toBe('{"items":1}\n200');
      expect(yield* curl(CATALOG, "/history")).toBe('["0001_items.sql","0002_tags.sql"]\n200');

      // The box's host key is checked on every deploy. A pinned key the box
      // does not present is refused before anything runs on it...
      const bogus = NodeChildProcess.spawnSync(
        "sh",
        [
          "-c",
          'd=$(mktemp -d) && ssh-keygen -q -t ed25519 -N "" -f "$d/k" && cut -d" " -f1,2 "$d/k.pub"; rm -rf "$d"',
        ],
        { encoding: "utf8" },
      ).stdout.trim();
      expect(bogus).toMatch(/^ssh-ed25519 /);
      const pinned = yield* alchemy("deploy", {
        SPROUTD_POOL_GREETING: "nope",
        SPROUTD_POOL_MIGRATIONS: "v2",
        SPROUTD_POOL_HOSTKEY: bogus,
      });
      expect(pinned.status).not.toBe(0);
      expect(`${pinned.stdout}${pinned.stderr}`).toContain("HostKeyMismatch");
      expect(yield* curl(HELLO, "/")).toBe("hej from sproutd\n\n200");
      // ...and so is a box whose key changed since the first deploy recorded it.
      const rotated = NodeChildProcess.spawnSync("sh", ["-c", ROTATE_HOST_KEYS], {
        encoding: "utf8",
      });
      expect(rotated.status, rotated.stderr).toBe(0);
      const changed = yield* alchemy("deploy", {
        SPROUTD_POOL_GREETING: "nope",
        SPROUTD_POOL_MIGRATIONS: "v2",
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => NodeChildProcess.spawnSync("sh", ["-c", RESTORE_HOST_KEYS])),
        ),
      );
      expect(changed.status).not.toBe(0);
      expect(`${changed.stdout}${changed.stderr}`).toContain("HostKeyMismatch");
      expect(yield* curl(HELLO, "/")).toBe("hej from sproutd\n\n200");

      const gone = yield* alchemy("destroy", { SPROUTD_POOL_MIGRATIONS: "v2" });
      expect(gone.status, gone.stderr.slice(-2000)).toBe(0);
      const after = NodeChildProcess.spawnSync(
        "sh",
        ["-c", "systemctl is-active sproutd; ls /opt/sproutd /srv/sproutd 2>&1; true"],
        { encoding: "utf8" },
      ).stdout;
      expect(after).not.toMatch(/^active/m);
      expect(after).toContain("No such file");
    }),
    { tags: ["local", "provider:sproutd"], timeout: 1_200_000 },
  );
});
