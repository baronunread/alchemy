/**
 * Hot-deploy compiled apps to the box over SSH: upload each app into a release
 * folder outside the folder `sproutd serve` watches, swap a symlink onto it
 * atomically, reload and probe. Nothing is ever staged inside the watched
 * folder (plan 2.3).
 *
 * The release folder is the unit of a deploy: it holds the compiled
 * `module.so`, the `wrangler.jsonc` the pool wrote, `build.json`, any
 * `assets/` and a `secrets.env`. Because the app's whole folder is swapped in
 * one `rename`, everything the file says about the app — its routes, its
 * vars, and the per-app listen port `dev.port` sproutd will read once slice
 * D3 lands (plan 2.5, owner Q3) — takes effect with the version, never before
 * it and never for an older one. This module therefore never picks a port,
 * listens on one or names a route: an app's port is whatever its wrangler
 * file declares, and the confirmation asks the operator API (`GET /apps`),
 * not a shared listener, so a daemon with one listener per app needs no
 * change here.
 *
 * The content hash that names a release covers the module, the wrangler file,
 * the build file, the assets and the secrets, so a change to any of them is a
 * new release and an unchanged app uploads nothing. An app's `/apps` version
 * is the daemon's hash of its `module.so`; a secrets-only change keeps it and
 * is confirmed by the reload, which the operator API runs inline before it
 * answers.
 *
 * @internal
 */
import { createHash } from "node:crypto";
import type { SshClient, SshServices } from "@alchemy.run/hetzner";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import { AppsSyncFailed } from "./Errors.ts";

/** One compiled app to put on the box. */
export interface AppToSync {
  /**
   * The app's name: its folder in the watched directory, and the `name` of
   * the wrangler file beside its module (sproutd names an app by that field).
   */
  readonly name: string;
  /** The local directory holding `module.so`, `wrangler.jsonc`, `build.json` and any `assets/`. */
  readonly dir: string;
  /** The app's secrets, written to `secrets.env` (0600) on the box. */
  readonly secrets: Readonly<Record<string, Redacted.Redacted<string>>>;
}

/** What a sync did, by app name. */
export interface SyncResult {
  readonly deployed: ReadonlyArray<string>;
  readonly unchanged: ReadonlyArray<string>;
  readonly removed: ReadonlyArray<string>;
}

/** Where a sync's apps live on the box and how to reach the operator API. */
export interface AppsSyncOptions {
  readonly ssh: SshClient;
  /** The watched folder: one symlink per app. */
  readonly appsDir: string;
  /** The release folders, outside the watched folder. */
  readonly releasesDir: string;
  readonly apps: ReadonlyArray<AppToSync>;
  /** Remove the symlinks (and releases) of apps no longer listed. Their data is kept. */
  readonly removeMissing: boolean;
  /** The box, for error messages. */
  readonly host?: string;
  /** The daemon's state directory, where `admin.path` and `admin.token` are. @default "/var/lib/sproutd" */
  readonly stateDir?: string;
  /** How long to wait for every app to report its new version. @default 60000 */
  readonly timeoutMs?: number;
}

/** The state directory `Sproutd.Install` makes, and the one `/var/lib/sproutd/admin.*` lives in. */
const DEFAULT_STATE_DIR = "/var/lib/sproutd";
/** How long a deploy may take to show up in `GET /apps`. */
const DEFAULT_TIMEOUT_MS = 60_000;
/** How often the probe asks the operator API. */
const PROBE_INTERVAL_MS = 500;
/** What sproutd serves as an app id: letters, digits, `-` and `_`, at most 64. */
const APP_NAME = /^[A-Za-z0-9_-]{1,64}$/;
/** A shell-style variable name, as `secrets.env` holds them. */
const SECRET_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** The suffix of a release folder: the first 16 hex characters of the content hash. */
const RELEASE_SUFFIX = /^[0-9a-f]{16}$/;

/** The files of one release, as read from the local app directory. */
interface ReleaseFile {
  /** The path inside the release folder, `/`-separated. */
  readonly rel: string;
  readonly bytes: Uint8Array;
}

/** One app, read and hashed locally, ready to upload. */
interface PreparedApp {
  readonly app: AppToSync;
  /** The release folder's name: `<name>-<hash>`. */
  readonly release: string;
  /** The version `GET /apps` reports for this module: the first 16 hex of `sha256(module.so)`. */
  readonly version: string;
  readonly files: ReadonlyArray<ReleaseFile>;
  /** The `secrets.env` text, empty when the app has no secrets. */
  readonly secrets: string;
}

/** One row of `GET /apps` (unknown fields, such as a port once D3 lands, are ignored). */
interface AppRow {
  readonly id: string;
  readonly state?: string | undefined;
  readonly version?: string | undefined;
}

/** `value` as one shell word. */
const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

/** A path without a trailing slash (except the root). */
const normalizeDir = (dir: string) => (dir.length > 1 ? dir.replace(/\/+$/, "") || "/" : dir);

/** The last segment of a path. */
const baseName = (value: string) => value.slice(value.lastIndexOf("/") + 1);

/** The message of a platform or SSH error. */
const messageOf = (error: unknown) =>
  typeof error === "object" && error !== null && "message" in error
    ? String((error as { message: unknown }).message)
    : String(error);

/** The failure a sync reports, with the box and the app when it has them. */
const failed = (input: {
  readonly host: string;
  readonly step: string;
  readonly message: string;
  readonly app?: string | undefined;
}) => new AppsSyncFailed(input);

/** Run a command on the box, with a failed command as a typed sync error. */
const remote = (ssh: SshClient, host: string, step: string, command: string, app?: string) =>
  ssh.exec(command).pipe(
    Effect.mapError(
      (error) =>
        new AppsSyncFailed({
          host,
          app,
          step,
          message: `ssh: ${messageOf(error)}`,
        }),
    ),
  );

/** Copy local bytes to a path on the box, with a failed copy as a typed sync error. */
const copy = (
  ssh: SshClient,
  host: string,
  step: string,
  bytes: Uint8Array,
  remotePath: string,
  app?: string,
) =>
  ssh.scp(bytes, remotePath).pipe(
    Effect.mapError(
      (error) =>
        new AppsSyncFailed({
          host,
          app,
          step,
          message: `scp ${remotePath}: ${messageOf(error)}`,
        }),
    ),
  );

/** Read a local file, with a failed read as a typed sync error. */
const readLocal = (host: string, path: string, app: AppToSync, rel: string) =>
  Effect.mapError(
    (error: unknown) =>
      new AppsSyncFailed({
        host,
        app: app.name,
        step: "read",
        message: `cannot read '${path}' (${rel}) of app '${app.name}': ${messageOf(error)}`,
      }),
  );

/** `sha256` of `bytes`, hex. */
const sha256 = (bytes: Uint8Array) =>
  Effect.sync(() => createHash("sha256").update(bytes).digest("hex"));

/** The `secrets.env` text of an app, refusing what the daemon cannot read. */
const secretsEnv = Effect.fn(function* (host: string, app: AppToSync) {
  const lines: string[] = [];
  for (const name of Object.keys(app.secrets).sort()) {
    if (!SECRET_NAME.test(name)) {
      return yield* new AppsSyncFailed({
        host,
        app: app.name,
        step: "secrets",
        message:
          `A secret of app '${app.name}' is named '${name}', which is not a shell-style name ` +
          `(letters, digits and '_', not starting with a digit).`,
      });
    }
    const value = Redacted.value(app.secrets[name]!);
    if (value.includes("\n") || value.includes("\r")) {
      return yield* new AppsSyncFailed({
        host,
        app: app.name,
        step: "secrets",
        message: `Secret '${name}' of app '${app.name}' contains a newline; secrets.env holds one 'NAME=VALUE' per line.`,
      });
    }
    lines.push(`${name}=${value}`);
  }
  return lines.length === 0 ? "" : `${lines.join("\n")}\n`;
});

/** Read one app's files and secrets, and name its release by their content hash. */
const prepareApp = Effect.fn(function* (host: string, app: AppToSync) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (!APP_NAME.test(app.name)) {
    return yield* new AppsSyncFailed({
      host,
      app: app.name,
      step: "read",
      message: `App '${app.name}' is not a name sproutd serves: use 1 to 64 letters, digits, '-' or '_'.`,
    });
  }
  const files: ReleaseFile[] = [];
  const read = (rel: string) =>
    Effect.gen(function* () {
      const abs = path.join(app.dir, rel);
      const bytes = yield* fs.readFile(abs).pipe(readLocal(host, abs, app, rel));
      files.push({ rel, bytes });
      return bytes;
    });
  const module = yield* read("module.so");
  yield* read("wrangler.jsonc");
  const buildPath = path.join(app.dir, "build.json");
  if (yield* fs.exists(buildPath).pipe(readLocal(host, buildPath, app, "build.json"))) {
    yield* read("build.json");
  }
  const assets = path.join(app.dir, "assets");
  if (yield* fs.exists(assets).pipe(readLocal(host, assets, app, "assets"))) {
    const entries = yield* fs
      .readDirectory(assets, { recursive: true })
      .pipe(readLocal(host, assets, app, "assets"));
    for (const entry of [...entries].sort()) {
      const abs = path.join(assets, entry);
      const info = yield* fs.stat(abs).pipe(readLocal(host, abs, app, `assets/${entry}`));
      if (info.type !== "File") continue;
      const bytes = yield* fs.readFile(abs).pipe(readLocal(host, abs, app, `assets/${entry}`));
      files.push({ rel: `assets/${entry}`, bytes });
    }
  }
  const secrets = yield* secretsEnv(host, app);
  const hash = yield* Effect.sync(() => {
    const digest = createHash("sha256");
    for (const file of [...files].sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))) {
      digest.update(file.rel);
      digest.update("\0");
      digest.update(createHash("sha256").update(file.bytes).digest("hex"));
      digest.update("\n");
    }
    digest.update(secrets);
    return digest.digest("hex");
  });
  const version = yield* sha256(module);
  return {
    app,
    release: `${app.name}-${hash.slice(0, 16)}`,
    version: version.slice(0, 16),
    files,
    secrets,
  } satisfies PreparedApp;
});

/** Whether `entry` in the releases directory is a release folder of app `name`. */
const isReleaseOf = (name: string, entry: string) => {
  if (!entry.startsWith(`${name}-`)) return false;
  return RELEASE_SUFFIX.test(entry.slice(name.length + 1));
};

/** One entry of the releases directory, by the app it belongs to (`undefined` when it is not a release folder). */
const releaseOwner = (entry: string) => {
  const separator = entry.lastIndexOf("-");
  if (separator <= 0) return undefined;
  const owner = entry.slice(0, separator);
  return RELEASE_SUFFIX.test(entry.slice(separator + 1)) && APP_NAME.test(owner)
    ? owner
    : undefined;
};

/** The rows of `GET /apps`, over the operator socket, with the token read on the box. */
const readApps = (ssh: SshClient, host: string, stateDir: string) => {
  const script = [
    "curl",
    "-fsS",
    "--max-time",
    "30",
    `--unix-socket "$(cat ${quote(`${stateDir}/admin.path`)})"`,
    `-H "Authorization: Bearer $(cat ${quote(`${stateDir}/admin.token`)})"`,
    "http://sproutd/apps",
  ].join(" ");
  return remote(ssh, host, "probe", `sudo -u sproutd sh -c ${quote(script)}`).pipe(
    Effect.flatMap((result) =>
      Effect.try({
        try: () => {
          const body: unknown = JSON.parse(result.stdout);
          if (!Array.isArray(body)) throw new Error("not a JSON array");
          return body.map((row): AppRow => {
            if (typeof row !== "object" || row === null || typeof (row as AppRow).id !== "string") {
              throw new Error("a row without an id");
            }
            return row as AppRow;
          });
        },
        catch: (error) =>
          new AppsSyncFailed({
            host,
            step: "probe",
            message: `GET /apps did not answer with the daemon's app list: ${messageOf(error)}`,
          }),
      }),
    ),
  );
};

/** Why the box does not (yet) serve `expected` and no longer serves `removed`, or `undefined` when it does. */
const mismatch = (
  rows: ReadonlyArray<AppRow>,
  expected: ReadonlyArray<{ readonly name: string; readonly version: string }>,
  removed: ReadonlyArray<string>,
) => {
  const seen = new Set<string>();
  for (const row of rows) {
    if (seen.has(row.id)) return `the box lists app '${row.id}' twice`;
    seen.add(row.id);
  }
  const byId = new Map(rows.map((row) => [row.id, row]));
  for (const app of expected) {
    const row = byId.get(app.name);
    if (row === undefined) return `app '${app.name}' is not loaded`;
    if (row.version !== app.version) {
      return `app '${app.name}' serves version ${row.version === undefined || row.version === "" ? "unknown" : row.version} instead of ${app.version}`;
    }
    if (row.state === "dead") return `app '${app.name}' loaded and died`;
  }
  for (const name of removed) if (byId.has(name)) return `app '${name}' is still loaded`;
  return undefined;
};

/**
 * Put `apps` on the box: upload to `releasesDir`, swap the symlinks in
 * `appsDir`, remove apps no longer listed when `removeMissing` is set, ask
 * `sproutd serve` to reload and wait until each app serves its new version.
 *
 * A sync that changes nothing uploads nothing, reloads nothing and probes
 * nothing.
 */
export const syncApps = (
  options: AppsSyncOptions,
): Effect.Effect<SyncResult, AppsSyncFailed, SshServices> =>
  Effect.gen(function* () {
    const ssh = options.ssh;
    const host = options.host ?? "";
    const appsDir = normalizeDir(options.appsDir);
    const releasesDir = normalizeDir(options.releasesDir);
    const stateDir = normalizeDir(options.stateDir ?? DEFAULT_STATE_DIR);
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

    if (appsDir === releasesDir) {
      return yield* failed({
        host,
        step: "prepare",
        message:
          `'${appsDir}' is both the watched folder and the releases folder. ` +
          `Releases are kept outside the watched folder so a staged copy can never claim the live app's route or port.`,
      });
    }

    const prepared = yield* Effect.forEach(options.apps, (app) => prepareApp(host, app), {
      concurrency: 1,
    });
    const names = new Set<string>();
    for (const one of prepared) {
      if (names.has(one.app.name)) {
        return yield* failed({
          host,
          step: "prepare",
          message: `App '${one.app.name}' is listed twice in one sync.`,
        });
      }
      names.add(one.app.name);
    }

    // Both folders must exist and be one filesystem: the swap is one atomic
    // rename of a symlink, and a rename cannot cross filesystems. An SSH user
    // that is not root reaches the same commands through passwordless `sudo`,
    // as `Sproutd.Install` requires of the box.
    const uid = (yield* remote(ssh, host, "prepare", "id -u")).stdout.trim();
    const sshUser = (yield* remote(ssh, host, "prepare", "id -un")).stdout.trim();
    const escalate = (script: string) => (uid === "0" ? script : `sudo -n sh -c ${quote(script)}`);
    yield* remote(
      ssh,
      host,
      "prepare",
      escalate(
        `mkdir -p ${quote(appsDir)} ${quote(releasesDir)} && test -d ${quote(appsDir)} && test -d ${quote(releasesDir)}`,
      ),
    );
    const devices = yield* remote(
      ssh,
      host,
      "prepare",
      `stat -c %d ${quote(releasesDir)} ${quote(appsDir)}`,
    );
    const [releasesDevice, appsDevice] = devices.stdout.trim().split(/\s+/);
    if (releasesDevice === undefined || appsDevice === undefined || releasesDevice !== appsDevice) {
      return yield* failed({
        host,
        step: "prepare",
        message:
          `'${releasesDir}' and '${appsDir}' are not on one filesystem ` +
          `(devices ${releasesDevice ?? "?"} and ${appsDevice ?? "?"}). The symlink swap is one atomic rename, ` +
          `so the releases folder has to sit beside the watched folder on the same disk.`,
      });
    }

    const list = (dir: string, step: string) =>
      remote(ssh, host, step, `ls -1A ${quote(dir)}`).pipe(
        Effect.map((result) =>
          result.stdout === "" ? [] : result.stdout.split("\n").filter((name) => name !== ""),
        ),
      );
    const appEntries = yield* list(appsDir, "prepare");
    const releaseEntries = yield* list(releasesDir, "prepare");

    const deployed: string[] = [];
    const unchanged: string[] = [];
    /** Where each app's symlink pointed before this sync: the release kept for a rollback. */
    const previous = new Map<string, string | undefined>();

    for (const one of prepared) {
      const name = one.app.name;
      const link = `${appsDir}/${name}`;
      const current = yield* remote(
        ssh,
        host,
        "prepare",
        `if [ -L ${quote(link)} ]; then readlink -- ${quote(link)}; fi`,
      );
      const target = current.stdout.trim() === "" ? undefined : baseName(current.stdout.trim());
      previous.set(name, target);
      if (target === one.release && releaseEntries.includes(one.release)) {
        unchanged.push(name);
        continue;
      }

      const staging = `${releasesDir}/.staging-${one.release}`;
      const final = `${releasesDir}/${one.release}`;
      // Leftovers of an earlier attempt at this app, never inside the watched folder.
      const stale = releaseEntries
        .filter((entry) => entry === `.link-${name}` || entry.startsWith(`.staging-${name}-`))
        .map((entry) => quote(`${releasesDir}/${entry}`));
      yield* remote(
        ssh,
        host,
        "upload",
        escalate(
          `rm -rf ${[quote(staging), ...stale].join(" ")} && mkdir -p ${quote(staging)} && chown ${quote(sshUser)} ${quote(staging)}`,
        ),
        name,
      );
      for (const file of one.files) {
        yield* copy(ssh, host, "upload", file.bytes, `${staging}/${file.rel}`, name);
      }
      if (one.secrets !== "") {
        yield* copy(
          ssh,
          host,
          "secrets",
          new TextEncoder().encode(one.secrets),
          `${staging}/secrets.env`,
          name,
        );
      }
      yield* remote(
        ssh,
        host,
        "own",
        escalate(
          `chmod -R u=rwX,go=rX ${quote(staging)}${one.secrets === "" ? "" : ` && chmod 600 ${quote(`${staging}/secrets.env`)}`} && chown -R sproutd ${quote(staging)}`,
        ),
        name,
      );
      // The release becomes visible under its final name only when it is
      // complete, and the swap is one rename of a symlink over a symlink. A
      // final folder with this content hash is already complete, so it is
      // reused rather than deleted (the live symlink may even point at it).
      yield* remote(
        ssh,
        host,
        "swap",
        escalate(
          `if [ -d ${quote(final)} ]; then rm -rf ${quote(staging)}; else mv -T ${quote(staging)} ${quote(final)}; fi && ` +
            `rm -f ${quote(`${releasesDir}/.link-${name}`)} && ` +
            `ln -s ${quote(final)} ${quote(`${releasesDir}/.link-${name}`)} && ` +
            `mv -T ${quote(`${releasesDir}/.link-${name}`)} ${quote(link)}`,
        ),
        name,
      );
      deployed.push(name);
    }

    // Apps the sync no longer lists: their symlink goes, then their releases.
    // sproutd removes the app after its grace period and keeps its data.
    const removed = new Set<string>();
    if (options.removeMissing) {
      for (const entry of appEntries) {
        if (names.has(entry) || !APP_NAME.test(entry)) continue;
        const link = `${appsDir}/${entry}`;
        const isLink = yield* remote(
          ssh,
          host,
          "remove",
          `if [ -L ${quote(link)} ]; then echo yes; fi`,
        );
        if (isLink.stdout.trim() !== "yes") continue;
        yield* remote(ssh, host, "remove", escalate(`rm -f ${quote(link)}`), entry);
        removed.add(entry);
      }
      const doomed: string[] = [];
      for (const entry of releaseEntries) {
        if (prepared.some((one) => isReleaseOf(one.app.name, entry))) continue;
        const owner = releaseOwner(entry);
        if (owner !== undefined) {
          removed.add(owner);
          doomed.push(entry);
          continue;
        }
        // A half-finished staging folder or a temp link: never a release anyone serves.
        if (entry.startsWith(".staging-") || entry.startsWith(".link-")) doomed.push(entry);
      }
      if (doomed.length > 0) {
        yield* remote(
          ssh,
          host,
          "remove",
          escalate(`rm -rf ${doomed.map((entry) => quote(`${releasesDir}/${entry}`)).join(" ")}`),
        );
      }
    }

    const removedNames = [...removed].sort();
    if (deployed.length === 0 && removedNames.length === 0) {
      return { deployed, unchanged, removed: removedNames };
    }

    // The reload is inline: when it answers, the daemon has applied (or
    // refused) every change, and its answer names how many apps it holds.
    const reload = [
      "curl",
      "-fsS",
      "--max-time",
      "30",
      "-X",
      "POST",
      `--unix-socket "$(cat ${quote(`${stateDir}/admin.path`)})"`,
      `-H "Authorization: Bearer $(cat ${quote(`${stateDir}/admin.token`)})"`,
      "http://sproutd/reload",
    ].join(" ");
    yield* remote(ssh, host, "reload", `sudo -u sproutd sh -c ${quote(reload)}`);

    const expected = prepared.map((one) => ({ name: one.app.name, version: one.version }));
    const interval = Math.min(PROBE_INTERVAL_MS, Math.max(1, timeoutMs));
    const attempts = Math.max(1, Math.ceil(timeoutMs / interval));
    const outcome = yield* readApps(ssh, host, stateDir).pipe(
      Effect.map((rows) => ({ rows, why: mismatch(rows, expected, removedNames) })),
      Effect.catch((error) =>
        Effect.succeed({ rows: [] as ReadonlyArray<AppRow>, why: messageOf(error) }),
      ),
      Effect.repeat({
        schedule: Schedule.spaced(Duration.millis(interval)),
        until: (probe) => probe.why === undefined,
        times: attempts,
      }),
    );
    if (outcome.why !== undefined) {
      return yield* failed({
        host,
        step: "probe",
        message:
          `The box did not serve the new version within ${timeoutMs} ms: ${outcome.why}. ` +
          `A module that fails to load leaves the previous version serving; the serve log says why.`,
      });
    }

    // One rollback stays: the release the symlink pointed at before this
    // sync. Every older release of an app this sync deployed goes.
    for (const one of prepared) {
      if (!deployed.includes(one.app.name)) continue;
      const keep = new Set(
        [one.release, previous.get(one.app.name)].filter(
          (entry): entry is string => entry !== undefined,
        ),
      );
      const older = releaseEntries.filter(
        (entry) => isReleaseOf(one.app.name, entry) && !keep.has(entry),
      );
      if (older.length === 0) continue;
      yield* remote(
        ssh,
        host,
        "cleanup",
        escalate(`rm -rf ${older.map((entry) => quote(`${releasesDir}/${entry}`)).join(" ")}`),
        one.app.name,
      );
    }

    return { deployed, unchanged, removed: removedNames };
  });
