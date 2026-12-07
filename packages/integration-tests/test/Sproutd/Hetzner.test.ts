/**
 * The sproutd pool on a real Hetzner Cloud Server (`SproutdHetzner.Server`).
 *
 * The case deploys the fixture stack (`fixtures/hetzner`: the rooms example's
 * Effect Worker and Durable Object, a plain Worker, and an Effect Worker with
 * a D1 database) to one new Server, checks the apps answer from the machine
 * running the suite, redeploys a change under a request loop, destroys the
 * stack, and checks through the Hetzner API that no Server, Firewall, SSH key
 * or primary IP carrying the fixture's label is left.
 *
 * It creates a billed Server, so it is off unless `SPROUTD_HETZNER=1` and
 * `HCLOUD_TOKEN` are set. `SPROUTD_HETZNER_TYPE` and `_LOCATION` pick the
 * Server (an in-stock x86 type), and the release and kit come from the
 * environment `fixtures/hetzner/box.ts` reads (`SPROUTD_POOL_RELEASE`,
 * `_RELEASE_SHA256`, `_KIT`, `_KIT_SHA256`): until sproutd is released, they
 * are a build served where the Server can download it. Until sproutd listens
 * on each Worker's own port, the apps are reached on sproutd's hostname
 * listener (8787) as `<name>.localhost`.
 */
import * as NodeChildProcess from "node:child_process";
import { chmodSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as Sproutd from "@alchemy.run/sproutd";
import { describe, expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";

const { test } = Test.make({ providers: Sproutd.providers() });

const HETZNER = process.env.SPROUTD_HETZNER === "1" && process.env.HCLOUD_TOKEN !== undefined;
const FIXTURE = `${import.meta.dirname}/fixtures/hetzner/stack.ts`;
const INTEGRATION = `${import.meta.dirname}/../..`;
const STAGE = "hetzner";
const LABEL = "purpose=sproutd-pool-test";

/** The apps' names: `${stack}-${stage}-${id}`, lowercased. */
const API = `sproutdhetzner-${STAGE}-api`;
const HELLO = `sproutdhetzner-${STAGE}-hello`;
const CATALOG = `sproutdhetzner-${STAGE}-catalog`;

/** Run the alchemy CLI on the fixture stack, as a user would. */
const alchemy = (command: "deploy" | "destroy", env: Record<string, string> = {}) =>
  Effect.sync(() => {
    const started = performance.now();
    const result = NodeChildProcess.spawnSync(
      "pnpm",
      ["exec", "alchemy", command, FIXTURE, "--stage", STAGE, "--yes"],
      { cwd: INTEGRATION, env: { ...process.env, CI: "1", ...env }, encoding: "utf8" },
    );
    return { ...result, seconds: Math.round((performance.now() - started) / 1000) };
  });

/** Fail with the end of the CLI's output when a deploy or destroy that must pass did not. */
const succeeded = (
  result: { status: number | null; stdout: string; stderr: string },
  what: string,
) =>
  result.status === 0
    ? Effect.void
    : Effect.die(
        new Error(`${what} failed:\n${`${result.stdout}\n${result.stderr}`.slice(-4000)}`),
      );

/** List one kind of Hetzner resource carrying the fixture's label. */
const listLabelled = (kind: "servers" | "firewalls" | "ssh_keys" | "primary_ips") =>
  Effect.promise(async () => {
    const response = await fetch(
      `https://api.hetzner.cloud/v1/${kind}?label_selector=${encodeURIComponent(LABEL)}`,
      { headers: { authorization: `Bearer ${process.env.HCLOUD_TOKEN}` } },
    );
    const body = (await response.json()) as Record<string, Array<Record<string, unknown>>>;
    return body[kind] ?? [];
  });

/** `curl` an app on sproutd's hostname listener on the Server. */
const curl = (ip: string, name: string, path: string, args: Array<string> = []) =>
  Effect.sync(
    () =>
      NodeChildProcess.spawnSync(
        "curl",
        [
          "-s",
          "-m",
          "10",
          "-o",
          "-",
          "-w",
          "\n%{http_code}",
          "-H",
          `host: ${name}.localhost`,
          ...args,
          `http://${ip}:8787${path}`,
        ],
        { encoding: "utf8" },
      ).stdout,
  );

/**
 * Request an app in a loop from this machine, counting answers that are not
 * 200 and keeping each one's code: `000` is the network between here and the
 * Server, anything else is the Server's answer.
 */
const startLoad = (ip: string, name: string) => {
  const dir = NodeChildProcess.spawnSync("mktemp", ["-d"], { encoding: "utf8" }).stdout.trim();
  const file = `${dir}/counts`;
  const codes = `${dir}/codes`;
  const loop = [
    "ok=0; failed=0",
    "while :; do",
    `  c=$(curl -s -o /dev/null -m 5 -w '%{http_code}' -H 'host: ${name}.localhost' http://${ip}:8787/ || true)`,
    `  if [ "$c" = 200 ]; then ok=$((ok+1)); else failed=$((failed+1)); echo "$c" >> ${codes}; fi`,
    `  echo "$ok $failed" > ${file}`,
    "  sleep 0.05",
    "done",
  ].join("\n");
  const child = NodeChildProcess.spawn("sh", ["-c", loop], { stdio: "ignore" });
  return {
    stop: () => {
      child.kill();
      const [ok, failed] = (readFileSync(file, "utf8").trim() || "0 0").split(" ").map(Number);
      let failures = "";
      try {
        failures = readFileSync(codes, "utf8").trim().split("\n").join(",");
      } catch {}
      return { ok: ok!, failed: failed!, failures };
    },
  };
};

/**
 * Write the Server's deploy key, which the stack's local state holds, to a
 * private temporary file, so the suite can change the Server's host keys.
 */
const deployKeyFile = () => {
  const dir = `${INTEGRATION}/.alchemy/state/SproutdHetzner/${STAGE}`;
  for (const name of readdirSync(dir)) {
    const row = JSON.parse(readFileSync(`${dir}/${name}`, "utf8")) as {
      resourceType?: string;
      attr?: { privateKey?: { __redacted__?: string } };
    };
    const key =
      row.resourceType === "Hetzner.Server" ? row.attr?.privateKey?.__redacted__ : undefined;
    if (key !== undefined) {
      const tmp = NodeChildProcess.spawnSync("mktemp", { encoding: "utf8" }).stdout.trim();
      writeFileSync(tmp, key.endsWith("\n") ? key : `${key}\n`, { mode: 0o600 });
      chmodSync(tmp, 0o600);
      return tmp;
    }
  }
  throw new Error("no Hetzner.Server deploy key in the local state");
};

/** Run a script on the Server as root, with the deploy key, trusting whatever host key it shows. */
const onServer = (ip: string, keyFile: string, script: string) =>
  NodeChildProcess.spawnSync(
    "ssh",
    [
      "-i",
      keyFile,
      "-o",
      "IdentitiesOnly=yes",
      "-o",
      "StrictHostKeyChecking=no",
      "-o",
      "UserKnownHostsFile=/dev/null",
      "-o",
      "LogLevel=ERROR",
      `root@${ip}`,
      script,
    ],
    { encoding: "utf8" },
  );

/** Replace the Server's SSH host keys, keeping the old ones to put back. */
const ROTATE_HOST_KEYS = [
  "set -eu",
  "mkdir -p /var/tmp/sproutd-hostkeys",
  "cp -p /etc/ssh/ssh_host_* /var/tmp/sproutd-hostkeys/",
  "rm -f /etc/ssh/ssh_host_*",
  "ssh-keygen -A >/dev/null",
  "systemctl restart ssh",
].join("\n");

/** Put the Server's own SSH host keys back. */
const RESTORE_HOST_KEYS = [
  "set -eu",
  "rm -f /etc/ssh/ssh_host_*",
  "cp -p /var/tmp/sproutd-hostkeys/ssh_host_* /etc/ssh/",
  "rm -rf /var/tmp/sproutd-hostkeys",
  "systemctl restart ssh",
].join("\n");

describe.sequential("sproutd pool on a Hetzner Server", () => {
  test.skipIf(!HETZNER)(
    "deploys the rooms example, redeploys under load, and destroys to nothing",
    Effect.gen(function* () {
      // The project may hold other Servers: none may carry the fixture's label before the run.
      expect(yield* listLabelled("servers")).toEqual([]);

      const first = yield* alchemy("deploy");
      yield* succeeded(first, "the first deploy");
      yield* Effect.log(`first deploy: ${first.seconds} s`);

      const servers = yield* listLabelled("servers");
      expect(servers.length).toBe(1);
      const server = servers[0] as {
        id: number;
        created: string;
        server_type: { name: string };
        public_net: { ipv4: { ip: string } };
      };
      const ip = server.public_net.ipv4.ip;
      yield* Effect.log(`server ${server.id} ${server.server_type.name} created ${server.created}`);
      expect((yield* listLabelled("firewalls")).length).toBe(1);
      expect((yield* listLabelled("ssh_keys")).length).toBe(1);

      // The apps answer from outside the Server, on its public address.
      const hello = yield* curl(ip, HELLO, "/").pipe(
        Effect.repeat({
          schedule: Schedule.spaced("2 seconds"),
          until: (body) => body.endsWith("\n200"),
          times: 15,
        }),
      );
      expect(hello).toBe("hello from sproutd\n\n200");
      const posted = yield* curl(ip, API, "/rooms/a10?author=pool", [
        "-X",
        "POST",
        "--data-binary",
        "hi",
      ]);
      const history = yield* curl(ip, API, "/rooms/a10");
      expect(history.endsWith("\n200"), `${posted} / ${history}`).toBe(true);
      expect(history).toContain('"text":"hi"');

      // The D1 migrations baked into the bundle run once, on first use.
      expect(yield* curl(ip, CATALOG, "/tables")).toBe('["d1_migrations","items"]\n200');
      expect(yield* curl(ip, CATALOG, "/add")).toBe("added\n200");
      expect(yield* curl(ip, CATALOG, "/items")).toBe('{"items":1}\n200');
      expect(yield* curl(ip, CATALOG, "/history")).toBe('["0001_items.sql"]\n200');

      // A change to one Worker redeploys it while a request loop sees no failed request.
      const load = startLoad(ip, HELLO);
      const second = yield* alchemy("deploy", {
        SPROUTD_POOL_GREETING: "hej",
        SPROUTD_POOL_MIGRATIONS: "v2",
      });
      const counts = load.stop();
      yield* Effect.log(
        `redeploy: ${second.seconds} s; load: ${counts.ok} ok, ${counts.failed} failed [${counts.failures}]`,
      );
      yield* succeeded(second, "the redeploy");
      expect(counts.ok, `the load loop ran: ${counts.ok}/${counts.failed}`).toBeGreaterThan(20);
      expect(counts.failed, `failed requests during the redeploy: ${counts.failures}`).toBe(0);
      expect(yield* curl(ip, HELLO, "/")).toBe("hej from sproutd\n\n200");
      expect(yield* curl(ip, API, "/rooms/a10")).toContain('"text":"hi"');
      expect(yield* curl(ip, CATALOG, "/tables")).toBe('["d1_migrations","items","tags"]\n200');
      expect(yield* curl(ip, CATALOG, "/items")).toBe('{"items":1}\n200');
      expect(yield* curl(ip, CATALOG, "/history")).toBe('["0001_items.sql","0002_tags.sql"]\n200');
      // The same Server served both deploys.
      const after = (yield* listLabelled("servers")) as Array<{ id: number }>;
      expect(after.map((s) => s.id)).toEqual([server.id]);

      // A Server whose host key changed since the first deploy recorded it is
      // refused, and the running apps are untouched. The keys are put back
      // before the destroy, which refuses a changed key too.
      const keyFile = deployKeyFile();
      const changed = yield* Effect.gen(function* () {
        const rotated = onServer(ip, keyFile, ROTATE_HOST_KEYS);
        expect(rotated.status, rotated.stderr).toBe(0);
        return yield* alchemy("deploy", {
          SPROUTD_POOL_GREETING: "nope",
          SPROUTD_POOL_MIGRATIONS: "v2",
        });
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            const restored = onServer(ip, keyFile, RESTORE_HOST_KEYS);
            rmSync(keyFile, { force: true });
            if (restored.status !== 0)
              throw new Error(`restoring the host keys: ${restored.stderr}`);
          }),
        ),
      );
      expect(changed.status).not.toBe(0);
      expect(`${changed.stdout}${changed.stderr}`).toContain("HostKeyMismatch");
      expect(yield* curl(ip, HELLO, "/")).toBe("hej from sproutd\n\n200");

      const gone = yield* alchemy("destroy", { SPROUTD_POOL_MIGRATIONS: "v2" });
      yield* Effect.log(`destroy: ${gone.seconds} s`);
      yield* succeeded(gone, "the destroy");
      const left = yield* Effect.all({
        servers: listLabelled("servers"),
        firewalls: listLabelled("firewalls"),
        sshKeys: listLabelled("ssh_keys"),
        primaryIps: listLabelled("primary_ips"),
      }).pipe(
        Effect.repeat({
          schedule: Schedule.spaced("3 seconds"),
          until: (found) => Object.values(found).every((list) => list.length === 0),
          times: 20,
        }),
      );
      expect(left).toEqual({ servers: [], firewalls: [], sshKeys: [], primaryIps: [] });
    }),
    { tags: ["live", "provider:sproutd", "provider:hetzner"], timeout: 1_800_000 },
  );
});
