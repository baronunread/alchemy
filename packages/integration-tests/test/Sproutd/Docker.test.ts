import * as NodeChildProcess from "node:child_process";
import * as Docker from "@alchemy.run/docker";
import * as Sproutd from "@alchemy.run/sproutd";
import * as SproutdDocker from "@alchemy.run/sproutd/Docker";
import { describe, expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Core from "@alchemy.run/test/Core";
import * as Workerd from "@alchemy.run/workerd";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import Api, { usePool } from "./fixtures/docker/api.ts";

const testOptions = {
  providers: Layer.mergeAll(Docker.providers(), Workerd.providers(), Sproutd.providers()),
};
const { test, beforeAll, afterAll } = Test.make(testOptions);
const stack = Core.scratchStack(testOptions, "SproutdDocker", import.meta.url);

/**
 * Run only against a Docker engine with this suite's own release: the local
 * pool runs an unreleased sproutd, so there is nothing to download. The gate is
 * the release artifacts, not Docker itself: with them set the suite expects a
 * daemon (and never skips because one is missing).
 */
const DOCKER = process.env.SPROUTD_DOCKER === "1";
const VERSION = process.env.SPROUTD_DOCKER_VERSION ?? "2026.12.22";
const RELEASE = process.env.SPROUTD_DOCKER_RELEASE;
const CHECKSUM = process.env.SPROUTD_DOCKER_RELEASE_SHA256;
const KIT = process.env.SPROUTD_DOCKER_KIT;
const KIT_CHECKSUM = process.env.SPROUTD_DOCKER_KIT_SHA256;

const artifacts = {
  ...(RELEASE === undefined
    ? {}
    : { release: { source: RELEASE, ...(CHECKSUM === undefined ? {} : { checksum: CHECKSUM }) } }),
  ...(KIT === undefined
    ? {}
    : { kit: { source: KIT, ...(KIT_CHECKSUM === undefined ? {} : { checksum: KIT_CHECKSUM }) } }),
};

/**
 * Docker is machine-wide, so a pool's name carries the stage: two worktrees, or
 * a checkout and its worktree, never share a container, volume or build folder.
 * Capped so `sproutd-<name>` stays under Docker's 63-character limit.
 */
const STAGE = stack.stage
  .toLowerCase()
  .replace(/[^a-z0-9-]+/g, "-")
  .replace(/^-+|-+$/g, "")
  .slice(0, 40)
  .replace(/-+$/, "");
const POOL = `pool-${STAGE}`;
/** The volume the pool keeps its apps' data in: `sproutd-<pool name>`. */
const POOL_VOLUME = `sproutd-${POOL}`;
const EPHEMERAL = `ephemeral-${STAGE}`;
const EPHEMERAL_VOLUME = `sproutd-${EPHEMERAL}`;

const Pool = SproutdDocker.Container("Pool", { name: POOL, version: VERSION, ...artifacts });
const Ephemeral = SproutdDocker.Container("Ephemeral", {
  name: EPHEMERAL,
  version: VERSION,
  retainData: false,
  ...artifacts,
});

/** Where a Worker answers: its name for the `Host` sproutd routes by, and its port. */
interface Located {
  name: string;
  url: string;
}

/** Deploy the rooms example and a plain Worker on the local pool. */
const poolProgram = (greeting: string) =>
  Effect.gen(function* () {
    usePool(Pool);
    const api = yield* Api;
    const hello = yield* Workerd.Worker("Hello", {
      main: `${import.meta.dirname}/fixtures/pool/hello.mjs`,
      isExternal: true,
      env: { GREETING: greeting },
    }).pipe(Effect.provide(Pool));
    return {
      api: { name: api.workerName, url: api.url },
      hello: { name: hello.workerName, url: hello.url },
    };
  });

const deployPool = (greeting: string) => stack.deploy(poolProgram(greeting));

/** Deploy the rooms example alone, on the pool that takes its data with it. */
const deployEphemeral = () =>
  stack.deploy(
    Effect.gen(function* () {
      usePool(Ephemeral);
      const api = yield* Api;
      return { api: { name: api.workerName, url: api.url } };
    }),
  );

/** `curl` a Worker through the port published on localhost, with sproutd's `Host`. */
const curl = (worker: Located, path: string, args: string[] = []) =>
  Effect.sync(() => {
    const { port } = new URL(worker.url);
    return NodeChildProcess.spawnSync(
      "curl",
      [
        "-s",
        "-o",
        "-",
        "-w",
        "\n%{http_code}",
        "-H",
        `host: ${worker.name}.localhost`,
        ...args,
        `http://127.0.0.1:${port}${path}`,
      ],
      { encoding: "utf8" },
    ).stdout;
  });

/**
 * Poll a Worker until it answers 200. `deploy` already waits for sproutd's
 * `/ready`, so this is only a belt against the very first request racing the
 * Worker's own startup. Bounded at 20s.
 */
const wait = (worker: Located, path: string) =>
  curl(worker, path).pipe(
    Effect.repeat({
      schedule: Schedule.spaced("500 millis"),
      until: (answer) => answer.endsWith("\n200"),
      times: 40,
    }),
    Effect.map((answer) => {
      expect(answer.endsWith("\n200"), answer).toBe(true);
      return answer;
    }),
  );

/** A `docker` command, so the suite can look at what the pool left on the engine. */
const docker = (...args: string[]) =>
  Effect.sync(() => NodeChildProcess.spawnSync("docker", args, { encoding: "utf8" }));

/** The ids of every container, running or not, that mounts `volume`. */
const containersOn = (volume: string) =>
  docker("ps", "-a", "--filter", `volume=${volume}`, "-q").pipe(
    Effect.map((output) => output.stdout.trim()),
  );

/** Whether a volume of exactly `name` exists. */
const volumeExists = (name: string) =>
  docker("volume", "ls", "--filter", `name=^${name}$`, "-q").pipe(
    Effect.map((output) => output.stdout.split("\n").some((line) => line.trim() === name)),
  );

/** Remove the suite's own containers, after an interrupted run. */
const cleanContainers = (volume: string) =>
  Effect.gen(function* () {
    const ids = yield* containersOn(volume);
    if (ids !== "") {
      yield* docker("rm", "-f", ...ids.split("\n").filter((id) => id !== ""));
    }
  });

/** Remove the suite's own containers and volumes, after an interrupted run. */
const clean = (volume: string) =>
  Effect.gen(function* () {
    yield* cleanContainers(volume);
    yield* docker("volume", "rm", "-f", volume);
  });

/** The host side of every port the pool publishes, as `docker ps` reports it. */
const publishedPorts = (volume: string) =>
  docker("ps", "--filter", `volume=${volume}`, "--format", "{{.Ports}}").pipe(
    Effect.map((output) => output.stdout.trim()),
  );

describe.skipIf(!DOCKER)("sproutd on Docker", () => {
  beforeAll(
    Effect.gen(function* () {
      if (process.env.NO_DESTROY) return;
      // Drop the state rows. The pool's volume is deliberately left in place:
      // a destroyed pool keeps it, and the next deploy has to adopt it (B2).
      yield* stack.destroy().pipe(Effect.ignore);
      // A container from an interrupted run would hold the pool's ports; the
      // volume it mounts is the one the deploy adopts.
      yield* cleanContainers(POOL_VOLUME);
      yield* clean(EPHEMERAL_VOLUME);
    }),
    { timeout: 120_000 },
  );

  afterAll.skipIf(!!process.env.NO_DESTROY)(
    Effect.gen(function* () {
      yield* clean(POOL_VOLUME);
      yield* clean(EPHEMERAL_VOLUME);
    }),
    { timeout: 60_000 },
  );

  test(
    "deploys the rooms example and a plain Worker, redeploys onto the same volume, and destroys",
    Effect.gen(function* () {
      const first = yield* deployPool("hello");
      expect(first.api.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      expect(first.hello.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

      // The Worker ports are published on loopback only, never on the LAN.
      const published = yield* publishedPorts(POOL_VOLUME);
      expect(published).toContain("127.0.0.1:");
      expect(published).not.toContain("0.0.0.0:");

      // The plain Worker answers on its own port, and sproutd routes it by name.
      yield* wait(first.hello, "/");
      expect(yield* curl(first.hello, "/")).toBe("hello from sproutd\n\n200");

      // The rooms example's Durable Object keeps its messages in SQLite.
      yield* wait(first.api, "/rooms/a7");
      const posted = yield* curl(first.api, "/rooms/a7?author=docker", [
        "-X",
        "POST",
        "--data-binary",
        "hi",
      ]);
      expect(posted.endsWith("\n200"), posted).toBe(true);
      const history = yield* curl(first.api, "/rooms/a7");
      expect(history.endsWith("\n200"), history).toBe(true);
      expect(history).toContain('"text":"hi"');

      // A redeploy replaces the image and restarts the container. The room's
      // data is in the volume, so it survives; the new greeting is served.
      const second = yield* deployPool("hej");
      yield* wait(second.hello, "/");
      expect(yield* curl(second.hello, "/")).toBe("hej from sproutd\n\n200");
      yield* wait(second.api, "/rooms/a7");
      const kept = yield* curl(second.api, "/rooms/a7");
      expect(kept.endsWith("\n200"), kept).toBe(true);
      expect(kept).toContain('"text":"hi"');

      // An unchanged redeploy is a no-op: the apps hash to the same build, the
      // context is identical, so the Docker cache returns the same image id,
      // and the Container's create args do not change.
      const plan = yield* stack.plan(poolProgram("hej"));
      expect(plan.resources["PoolBuild"]?.action).toBe("noop");
      expect(plan.resources["PoolImage"]?.action).toBe("noop");
      expect(plan.resources["PoolContainer"]?.action).toBe("noop");

      // The container goes with the stack, and the volume stays by default.
      expect(yield* containersOn(POOL_VOLUME)).not.toBe("");
      yield* stack.destroy();
      expect(yield* containersOn(POOL_VOLUME)).toBe("");
      expect(yield* volumeExists(POOL_VOLUME)).toBe(true);

      // `destroy` dropped the state row but kept the volume: the next deploy
      // adopts it, so the room's messages are still there.
      const third = yield* deployPool("hej");
      yield* wait(third.api, "/rooms/a7");
      const survived = yield* curl(third.api, "/rooms/a7");
      expect(survived.endsWith("\n200"), survived).toBe(true);
      expect(survived).toContain('"text":"hi"');

      yield* stack.destroy();
      expect(yield* containersOn(POOL_VOLUME)).toBe("");
      expect(yield* volumeExists(POOL_VOLUME)).toBe(true);
    }),
    { tags: ["local", "provider:sproutd", "provider:docker"], timeout: 1_200_000 },
  );

  test(
    "takes the volume with the container when the pool is asked to",
    Effect.gen(function* () {
      const { api } = yield* deployEphemeral();
      yield* wait(api, "/rooms/b");
      expect(
        yield* curl(api, "/rooms/b?author=docker", ["-X", "POST", "--data-binary", "bye"]),
      ).toContain("\n200");
      expect(yield* volumeExists(EPHEMERAL_VOLUME)).toBe(true);

      yield* stack.destroy();
      expect(yield* containersOn(EPHEMERAL_VOLUME)).toBe("");
      expect(yield* volumeExists(EPHEMERAL_VOLUME)).toBe(false);
    }),
    { tags: ["local", "provider:sproutd", "provider:docker"], timeout: 1_200_000 },
  );
});
