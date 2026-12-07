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
 * The box is not ours (BYOC), so:
 *
 * - every file travels on stdin to a quoted path, never through a remote
 *   shell's expansion, and asset names are checked before anything is sent;
 * - the staging folder is 0700 and written with `umask 077`, so `secrets.env`
 *   is never readable by anyone else, not even for a moment;
 * - one sync at a time holds a `flock` on the box for its whole run (a held
 *   SSH session, so a deploy machine that dies releases it);
 * - the operator token is read on the box as `sproutd`, never as root (the
 *   state folder is the daemon's to write), and handed to `curl` on stdin,
 *   never on a command line;
 * - the apps and releases folders are root's, and anything in them root did
 *   not make is removed before a sync writes there;
 * - `timeoutMs` is a deadline for the reload and the probe together.
 *
 * The content hash that names a release covers the module, the wrangler file,
 * the build file, the assets, and an HMAC of the secrets under a random key
 * kept on the box (so the name never lets anyone test a guess of a secret), so
 * a change to any of them is a new release and an unchanged app uploads
 * nothing. An app counts as unchanged only once its release has been
 * confirmed by the probe (`.verified-<name>`): a deploy whose probe failed is
 * rolled back, and the next sync deploys it again and checks it again. An
 * app's `/apps` version is the daemon's hash of its `module.so`; a
 * secrets-only change keeps it and is confirmed by the reload, which the
 * operator API runs inline before it answers.
 *
 * @internal
 */
import { createHash, createHmac, randomBytes } from "node:crypto";
import type { SshServices } from "@alchemy.run/hetzner";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import type { BoxSsh } from "./BoxSsh.ts";
import { AppsSyncFailed, BoxClaimed } from "./Errors.ts";
import { OWNER_FILE } from "./Unit.ts";

/** One compiled app to put on the box. */
export interface AppToSync {
  /**
   * The app's name: its folder in the watched directory, and the `name` of
   * the wrangler file beside its module (sproutd names an app by that field).
   */
  readonly name: string;
  /** The local directory holding `module.so`, `wrangler.jsonc`, `build.json` and any `assets/`. */
  readonly dir: string;
  /** The app's secrets, written to `secrets.env` on the box (never readable by anyone but root and the daemon). */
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
  /** A session from `openBoxSsh`, with the box's host key checked. */
  readonly ssh: BoxSsh;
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
  /** The deadline for the reload and for every app to report its new version. @default 60000 */
  readonly timeoutMs?: number;
  /**
   * A sync that deploys nothing (a delete) succeeds once the links are gone
   * when the daemon is not there to ask: no `sproutd` user, no operator
   * socket, or nothing listening on it. A daemon that answers must reload.
   * @default false
   */
  readonly daemonMayBeGone?: boolean;
  /**
   * The pool that owns the box, as `Sproutd.Install` claimed it in
   * `/opt/sproutd/.owner`: a box claimed by another pool is refused before
   * anything is written. Unset, no claim is checked.
   */
  readonly owner?: string;
}

/** The state directory `Sproutd.Install` makes, and the one `/var/lib/sproutd/admin.*` lives in. */
const DEFAULT_STATE_DIR = "/var/lib/sproutd";
/** How long a deploy may take to show up in `GET /apps`. */
const DEFAULT_TIMEOUT_MS = 60_000;
/** How often the probe asks the operator API. */
const PROBE_INTERVAL_MS = 500;
/** How long one call to the operator API may take. */
const API_TIMEOUT_SECONDS = 5;
/** How long one SSH step may take. */
const STEP_TIMEOUT_MS = 120_000;
/** How long one file's upload may take. */
const UPLOAD_TIMEOUT_MS = 600_000;
/** How long another sync may hold the box before this one gives up. */
const LOCK_TIMEOUT_SECONDS = 120;
/** What sproutd serves as an app id: letters, digits, `-` and `_`, at most 64. */
const APP_NAME = /^[A-Za-z0-9_-]{1,64}$/;
/** A shell-style variable name, as `secrets.env` holds them. */
const SECRET_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** The suffix of a release folder: the first 16 hex characters of the content hash. */
const RELEASE_SUFFIX = /^[0-9a-f]{16}$/;
/** A folder on the box this module writes to: absolute, and nothing a path could be confused by. */
const BOX_DIR = /^\/[A-Za-z0-9._@+/-]*$/;
/** What one asset path segment may not hold: control characters, NUL and backslash. */
const BAD_SEGMENT = /[\u0000-\u001f\u007f\\]/;

/** The files of one release, as read from the local app directory. */
interface ReleaseFile {
  /** The path inside the release folder, `/`-separated. */
  readonly rel: string;
  readonly bytes: Uint8Array;
}

/** One app, read and hashed locally, ready to upload once the box's naming key is known. */
interface ReadApp {
  readonly app: AppToSync;
  /** The version `GET /apps` reports for this module: the first 16 hex of `sha256(module.so)`. */
  readonly version: string;
  readonly files: ReadonlyArray<ReleaseFile>;
  /** The hash of every file's path and content. */
  readonly filesDigest: string;
  /** The `secrets.env` text, empty when the app has no secrets. */
  readonly secrets: string;
}

/** One app with its release name. */
interface PreparedApp extends ReadApp {
  /** The release folder's name: `<name>-<hash>`. */
  readonly release: string;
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

/** A short random hex suffix, for a temp name on the box. */
const nonce = Effect.sync(() => randomBytes(6).toString("hex"));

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
    if (value.includes("\n") || value.includes("\r") || value.includes("\0")) {
      return yield* new AppsSyncFailed({
        host,
        app: app.name,
        step: "secrets",
        message: `Secret '${name}' of app '${app.name}' contains a newline or a NUL; secrets.env holds one 'NAME=VALUE' per line.`,
      });
    }
    lines.push(`${name}=${value}`);
  }
  return lines.length === 0 ? "" : `${lines.join("\n")}\n`;
});

/** Why `rel` (a path under `assets/`) cannot be sent to the box, or `undefined` when it can. */
const invalidAssetPath = (rel: string): string | undefined => {
  if (rel.length > 1024) return "is longer than 1024 characters";
  for (const segment of rel.split("/")) {
    if (segment === "" || segment === "." || segment === "..")
      return "has an empty, '.' or '..' segment";
    if (BAD_SEGMENT.test(segment)) return "holds a control character, a NUL or a backslash";
    if (Buffer.byteLength(segment) > 255) return "has a segment longer than 255 bytes";
  }
  return undefined;
};

/** Read one app's files and secrets, and hash their content. */
const readApp = Effect.fn(function* (host: string, app: AppToSync) {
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
    const root = yield* fs.realPath(assets).pipe(readLocal(host, assets, app, "assets"));
    const entries = yield* fs
      .readDirectory(assets, { recursive: true })
      .pipe(readLocal(host, assets, app, "assets"));
    for (const entry of [...entries].sort()) {
      const rel = entry.split(path.sep).join("/");
      const abs = path.join(assets, entry);
      // A symlink would upload whatever it points at (a key, a config) as a
      // public asset: refuse it, and anything that resolves outside assets/.
      const isLink = yield* fs.readLink(abs).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
      const real = yield* fs.realPath(abs).pipe(readLocal(host, abs, app, `assets/${rel}`));
      if (isLink || !real.startsWith(`${root}${path.sep}`)) {
        return yield* new AppsSyncFailed({
          host,
          app: app.name,
          step: "read",
          message: `assets/${rel} of app '${app.name}' is a symlink or resolves outside assets/; assets are uploaded as they are, so a link is refused.`,
        });
      }
      const info = yield* fs.stat(abs).pipe(readLocal(host, abs, app, `assets/${rel}`));
      if (info.type !== "File") continue;
      const bad = invalidAssetPath(rel);
      if (bad !== undefined) {
        return yield* new AppsSyncFailed({
          host,
          app: app.name,
          step: "read",
          message: `The asset path ${JSON.stringify(rel)} of app '${app.name}' ${bad}.`,
        });
      }
      const bytes = yield* fs.readFile(abs).pipe(readLocal(host, abs, app, `assets/${rel}`));
      files.push({ rel: `assets/${rel}`, bytes });
    }
  }
  const secrets = yield* secretsEnv(host, app);
  const filesDigest = yield* Effect.sync(() => {
    const digest = createHash("sha256");
    for (const file of [...files].sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))) {
      digest.update(file.rel);
      digest.update("\0");
      digest.update(createHash("sha256").update(file.bytes).digest("hex"));
      digest.update("\n");
    }
    return digest.digest("hex");
  });
  const version = yield* sha256(module);
  return {
    app,
    version: version.slice(0, 16),
    files,
    filesDigest,
    secrets,
  } satisfies ReadApp;
});

/** The release name of `one`: its files' hash and an HMAC of its secrets under the box's key. */
const nameRelease = (one: ReadApp, key: string): Effect.Effect<PreparedApp> =>
  Effect.sync(() => {
    const secrets = createHmac("sha256", key).update(one.secrets).digest("hex");
    const hash = createHash("sha256")
      .update(one.filesDigest)
      .update("\n")
      .update(secrets)
      .digest("hex");
    return { ...one, release: `${one.app.name}-${hash.slice(0, 16)}` };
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

/**
 * A call to the operator API. The daemon answers only its own user (it checks
 * the peer of its socket), and the state directory is the daemon's to write,
 * so the whole call runs as `sproutd` through `runuser`: root never opens a
 * file there. A `sproutd` process that points `admin.token` at `/etc/shadow`
 * makes this call fail, never read the file. The token goes to `curl` on
 * stdin (`-H @-`) from the shell's own `printf`, so it is never in any
 * process's arguments.
 */
export const apiScript = (stateDir: string, method: "GET" | "POST", route: string) =>
  [
    "set -eu",
    `runuser -u sproutd -- sh -c ${quote(
      [
        "set -eu",
        `token="$(cat "$1/admin.token")"`,
        `sock="$(cat "$1/admin.path")"`,
        `printf 'Authorization: Bearer %s\\n' "$token" |`,
        `  curl -fsS --max-time ${API_TIMEOUT_SECONDS} -X ${method} -H @- --unix-socket "$sock" ${quote(`http://sproutd${route}`)}`,
      ].join("\n"),
    )} sh ${quote(stateDir)}`,
    "",
  ].join("\n");

/**
 * Whether the daemon is there to ask at all, run as `sproutd`: `daemon=absent`
 * when there is no `sproutd` user, no operator socket, or nothing listening on
 * it (curl's exit 7), else `daemon=up`. A delete of a box whose daemon is gone
 * removes the links and needs no reload; one whose daemon answers must reload.
 */
const daemonScript = (stateDir: string) =>
  [
    "set -eu",
    "if ! id -u sproutd >/dev/null 2>&1; then echo daemon=absent; exit 0; fi",
    `runuser -u sproutd -- sh -c ${quote(
      [
        `sock="$(cat "$1/admin.path" 2>/dev/null || true)"`,
        `if [ -z "$sock" ] || [ ! -S "$sock" ]; then echo daemon=absent; exit 0; fi`,
        `rc=0; curl -sS --max-time ${API_TIMEOUT_SECONDS} -o /dev/null --unix-socket "$sock" http://sproutd/apps 2>/dev/null || rc=$?`,
        `if [ "$rc" = 7 ]; then echo daemon=absent; else echo daemon=up; fi`,
      ].join("\n"),
    )} sh ${quote(stateDir)}`,
    "",
  ].join("\n");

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

/** The `key=value` lines a script prints, as pairs (repeats kept). */
const pairsOf = (stdout: string) =>
  stdout
    .split("\n")
    .filter((line) => line.includes("="))
    .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)] as const);

/**
 * Put `apps` on the box: upload to `releasesDir`, swap the symlinks in
 * `appsDir`, remove apps no longer listed when `removeMissing` is set, ask
 * `sproutd serve` to reload and wait until each app serves its new version.
 * A deploy the box does not confirm in time is rolled back (each swapped
 * symlink put back where it was) and the sync fails.
 *
 * A sync that changes nothing uploads and reloads nothing; it asks `GET /apps`
 * once, and reloads only if the box does not serve what was last confirmed.
 */
export const syncApps = (
  options: AppsSyncOptions,
): Effect.Effect<SyncResult, AppsSyncFailed | BoxClaimed, SshServices> =>
  Effect.gen(function* () {
    const ssh = options.ssh;
    const host = options.host ?? ssh.host;
    const appsDir = normalizeDir(options.appsDir);
    const releasesDir = normalizeDir(options.releasesDir);
    const stateDir = normalizeDir(options.stateDir ?? DEFAULT_STATE_DIR);
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

    for (const [what, dir] of [
      ["appsDir", appsDir],
      ["releasesDir", releasesDir],
      ["stateDir", stateDir],
    ] as const) {
      if (!BOX_DIR.test(dir) || dir.split("/").includes("..")) {
        return yield* failed({
          host,
          step: "prepare",
          message: `${what} '${dir}' is not an absolute path of letters, digits and ._@+-.`,
        });
      }
    }
    if (appsDir === releasesDir) {
      return yield* failed({
        host,
        step: "prepare",
        message:
          `'${appsDir}' is both the watched folder and the releases folder. ` +
          `Releases are kept outside the watched folder so a staged copy can never claim the live app's route or port.`,
      });
    }

    const read = yield* Effect.forEach(options.apps, (app) => readApp(host, app), {
      concurrency: 1,
    });
    const names = new Set<string>();
    for (const one of read) {
      if (names.has(one.app.name)) {
        return yield* failed({
          host,
          step: "prepare",
          message: `App '${one.app.name}' is listed twice in one sync.`,
        });
      }
      names.add(one.app.name);
    }

    // Every step on the box runs as root: through `sudo -n` for an SSH user
    // that is not root, as `Sproutd.Install` requires of the box.
    const uid = yield* ssh.run("id -u", { timeoutMs: STEP_TIMEOUT_MS }).pipe(
      Effect.map((result) => result.stdout.trim()),
      Effect.mapError((error) =>
        failed({ host, step: "prepare", message: `ssh: ${error.message}` }),
      ),
    );
    const sudo = uid !== "0";
    const box = (
      step: string,
      script: string,
      extra?: {
        readonly app?: string;
        readonly stdin?: Uint8Array | string;
        readonly timeoutMs?: number;
      },
    ) =>
      ssh
        .run(script, {
          sudo,
          stdin: extra?.stdin,
          timeoutMs: extra?.timeoutMs ?? STEP_TIMEOUT_MS,
        })
        .pipe(
          Effect.mapError((error) =>
            failed({ host, app: extra?.app, step, message: `ssh: ${error.message}` }),
          ),
        );

    // Both folders must exist and be one filesystem: the swap is one atomic
    // rename of a symlink, and a rename cannot cross filesystems.
    //
    // Root writes both folders (links, release folders, markers, the naming
    // key, the lock), so neither may be the daemon's: a `sproutd` process
    // that could plant a link there would turn each of those writes into a
    // root write of any file. Both are made `root:sproutd 0755` (the daemon
    // only reads them), and anything in them root did not make (left by an
    // earlier install that gave them to `sproutd`) is removed before the
    // first write.
    const lock = `${releasesDir}/.lock`;
    const devices = yield* box(
      "prepare",
      [
        "set -eu",
        `if getent group sproutd >/dev/null 2>&1; then group=sproutd; else group=root; fi`,
        `for dir in ${quote(appsDir)} ${quote(releasesDir)}; do`,
        `  if [ -L "$dir" ]; then echo "$dir is a symlink; the apps and releases folders must be real folders" >&2; exit 1; fi`,
        `  mkdir -p -- "$dir"`,
        `  chown "root:$group" "$dir"`,
        `  chmod 0755 "$dir"`,
        `  find "$dir" -mindepth 1 -maxdepth 1 ! -user root -exec rm -rf -- {} +`,
        `done`,
        `touch ${quote(lock)}`,
        `stat -c %d ${quote(releasesDir)} ${quote(appsDir)}`,
      ].join("\n"),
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

    // One sync at a time, for the whole run: a held session keeps the flock,
    // and the box releases it when the session ends, however it ends.
    yield* ssh
      .hold(
        [
          `exec 9< ${quote(lock)}`,
          `if ! flock -w ${LOCK_TIMEOUT_SECONDS} 9; then echo "another sync holds ${lock}" >&2; exit 1; fi`,
          "echo locked",
          "exec cat >/dev/null",
        ].join("\n"),
        { ready: "locked", timeoutMs: (LOCK_TIMEOUT_SECONDS + 30) * 1000, sudo },
      )
      .pipe(
        Effect.mapError((error) =>
          failed({ host, step: "lock", message: `could not take the sync lock: ${error.message}` }),
        ),
      );

    // What the box holds now, read under the lock: the naming key (made on
    // the first sync), each app's link and last confirmed release, and the
    // entries of both folders.
    const key = `${releasesDir}/.name-key`;
    const inspect = yield* box(
      "prepare",
      [
        "set -eu",
        `if [ ! -s ${quote(key)} ]; then`,
        `  (umask 077; head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \\n' > ${quote(`${key}.new`)})`,
        `  mv -f ${quote(`${key}.new`)} ${quote(key)}`,
        `fi`,
        `printf 'key=%s\\n' "$(cat ${quote(key)})"`,
        `if [ -f ${quote(OWNER_FILE)} ]; then printf 'owner=%s\\n' "$(cat ${quote(OWNER_FILE)})"; fi`,
        ...[...names].flatMap((name) => [
          `if [ -L ${quote(`${appsDir}/${name}`)} ]; then printf 'link=%s=%s\\n' ${quote(name)} "$(readlink -- ${quote(`${appsDir}/${name}`)})"; fi`,
          `if [ -f ${quote(`${releasesDir}/.verified-${name}`)} ]; then printf 'verified=%s=%s\\n' ${quote(name)} "$(cat ${quote(`${releasesDir}/.verified-${name}`)})"; fi`,
        ]),
        `ls -1A ${quote(releasesDir)} | while IFS= read -r entry; do printf 'entry=%s\\n' "$entry"; done`,
        `ls -1A ${quote(appsDir)} | while IFS= read -r entry; do printf 'app=%s\\n' "$entry"; done`,
      ].join("\n"),
    );
    let namingKey = "";
    let claimedBy: string | undefined;
    const links = new Map<string, string>();
    const verified = new Map<string, string>();
    const releaseEntries: string[] = [];
    const appEntries: string[] = [];
    for (const [k, v] of pairsOf(inspect.stdout)) {
      if (k === "key") namingKey = v.trim();
      else if (k === "owner") claimedBy = v.trim();
      else if (k === "link" || k === "verified") {
        const at = v.indexOf("=");
        (k === "link" ? links : verified).set(v.slice(0, at), v.slice(at + 1).trim());
      } else if (k === "entry") releaseEntries.push(v);
      else if (k === "app") appEntries.push(v);
    }
    if (!/^[0-9a-f]{64}$/.test(namingKey)) {
      return yield* failed({
        host,
        step: "prepare",
        message: `the box's naming key in ${key} is unreadable`,
      });
    }
    // One box, one pool: this sync removes every app it does not list, so a
    // box another pool claimed is left alone.
    if (options.owner !== undefined && claimedBy !== undefined && claimedBy !== options.owner) {
      return yield* new BoxClaimed({
        host,
        owner: claimedBy,
        claimant: options.owner,
        message:
          `'${host}' is claimed by sproutd pool '${claimedBy}', not '${options.owner}'. One box hosts ` +
          `one pool: each one owns every app sproutd serves there. Give this pool its own box.`,
      });
    }
    const prepared = yield* Effect.forEach(read, (one) => nameRelease(one, namingKey));

    const deployed: string[] = [];
    const unchanged: string[] = [];
    /** Where each deployed app's symlink pointed before this sync: put back if the probe fails. */
    const previous = new Map<string, string | undefined>();

    for (const one of prepared) {
      const name = one.app.name;
      const link = `${appsDir}/${name}`;
      const final = `${releasesDir}/${one.release}`;
      const current = links.get(name);
      const target = current === undefined ? undefined : baseName(current);
      if (
        target === one.release &&
        verified.get(name) === one.release &&
        releaseEntries.includes(one.release)
      ) {
        unchanged.push(name);
        continue;
      }
      // The link may already point here (a deploy whose probe failed and was
      // not rolled back): it is swapped again, reloaded and probed again.
      previous.set(name, target === one.release ? verified.get(name) : target);

      if (!releaseEntries.includes(one.release)) {
        const staging = `${releasesDir}/.staging-${one.release}-${yield* nonce}`;
        yield* box("upload", `install -d -m 0700 ${quote(staging)}`, { app: name });
        const uploads = [
          ...one.files,
          ...(one.secrets === ""
            ? []
            : [{ rel: "secrets.env", bytes: new TextEncoder().encode(one.secrets) }]),
        ];
        for (const file of uploads) {
          const dest = `${staging}/${file.rel}`;
          const dir = dest.slice(0, dest.lastIndexOf("/"));
          // stdin to a quoted path: no remote shell ever expands a file name,
          // and umask 077 makes every file 0600 from its first byte.
          yield* box(
            file.rel === "secrets.env" ? "secrets" : "upload",
            `umask 077\nmkdir -p -- ${quote(dir)}\ncat > ${quote(dest)}`,
            { app: name, stdin: file.bytes, timeoutMs: UPLOAD_TIMEOUT_MS },
          );
        }
        // The daemon reads the release; nobody else can, and it cannot rewrite
        // its own code. secrets.env stays unreadable to others throughout.
        yield* box(
          "own",
          [
            "set -eu",
            `chown -R root:sproutd ${quote(staging)}`,
            `chmod -R u=rwX,g=rX,o= ${quote(staging)}`,
            ...(one.secrets === "" ? [] : [`chmod 0440 ${quote(`${staging}/secrets.env`)}`]),
            `chmod 0750 ${quote(staging)}`,
            `mv -T ${quote(staging)} ${quote(final)}`,
          ].join("\n"),
          { app: name },
        );
      }
      // The swap is one rename of a symlink over a symlink, inside one folder.
      const temp = `${releasesDir}/.link-${name}-${yield* nonce}`;
      yield* box(
        "swap",
        `set -eu\nln -s ${quote(final)} ${quote(temp)}\nif ! mv -T ${quote(temp)} ${quote(link)}; then rm -f ${quote(temp)}; echo "the symlink swap failed: a bind mount between the two folders makes rename fail even on one device" >&2; exit 1; fi`,
        { app: name },
      );
      deployed.push(name);
    }

    // Apps the sync no longer lists: their symlink goes, then their releases.
    // sproutd removes the app after its grace period and keeps its data.
    const removed = new Set<string>();
    if (options.removeMissing) {
      const doomed: string[] = [];
      for (const entry of appEntries) {
        if (names.has(entry) || !APP_NAME.test(entry)) continue;
        const gone = yield* box(
          "remove",
          `if [ -L ${quote(`${appsDir}/${entry}`)} ]; then rm -f ${quote(`${appsDir}/${entry}`)}; echo yes; fi`,
          { app: entry },
        );
        if (gone.stdout.trim() === "yes") removed.add(entry);
      }
      for (const entry of releaseEntries) {
        if (prepared.some((one) => isReleaseOf(one.app.name, entry))) continue;
        const owner = releaseOwner(entry);
        if (owner !== undefined) {
          removed.add(owner);
          doomed.push(entry);
          continue;
        }
        // A half-finished staging folder or a temp link of a sync that died:
        // under the lock, no live sync owns one.
        if (entry.startsWith(".staging-") || entry.startsWith(".link-")) doomed.push(entry);
        if (entry.startsWith(".verified-") && !names.has(entry.slice(".verified-".length))) {
          doomed.push(entry);
        }
      }
      if (doomed.length > 0) {
        yield* box(
          "remove",
          `rm -rf -- ${doomed.map((entry) => quote(`${releasesDir}/${entry}`)).join(" ")}`,
        );
      }
    }
    const removedNames = [...removed].sort();

    const expected = prepared.map((one) => ({ name: one.app.name, version: one.version }));
    const readApps = box("probe", apiScript(stateDir, "GET", "/apps"), {
      timeoutMs: (API_TIMEOUT_SECONDS + 10) * 1000,
    }).pipe(
      Effect.flatMap((result) =>
        Effect.try({
          try: () => {
            const body: unknown = JSON.parse(result.stdout);
            if (!Array.isArray(body)) throw new Error("not a JSON array");
            return body.map((row): AppRow => {
              if (
                typeof row !== "object" ||
                row === null ||
                typeof (row as AppRow).id !== "string"
              ) {
                throw new Error("a row without an id");
              }
              return row as AppRow;
            });
          },
          catch: (error) =>
            failed({
              host,
              step: "probe",
              message: `GET /apps did not answer with the daemon's app list: ${messageOf(error)}`,
            }),
        }),
      ),
    );
    const probeOnce = readApps.pipe(
      Effect.map((rows) => mismatch(rows, expected, removedNames)),
      Effect.catch((error) => Effect.succeed(messageOf(error))),
    );

    // A delete may find the daemon already gone (stopped, half-removed, no
    // `sproutd` user): with nothing serving, removing the links is the whole
    // job. A daemon that answers must still reload and confirm.
    if (options.daemonMayBeGone === true && deployed.length === 0) {
      const daemon = yield* box("probe", daemonScript(stateDir), {
        timeoutMs: (API_TIMEOUT_SECONDS + 10) * 1000,
      });
      if (daemon.stdout.includes("daemon=absent")) {
        return { deployed, unchanged, removed: removedNames };
      }
    }

    // Nothing changed: one look, and a reload only if the box drifted from
    // what was last confirmed (a daemon restart, a failed reload).
    if (deployed.length === 0 && removedNames.length === 0) {
      const drift = yield* probeOnce;
      if (drift === undefined) return { deployed, unchanged, removed: removedNames };
    }

    // The reload is inline: when it answers, the daemon has applied (or
    // refused) every change. It must succeed: a secrets-only change keeps the
    // module's version, so the probe alone cannot tell a reload that applied
    // it from one that failed, and the old secret would keep serving. A failed
    // reload is retried. Then the probe, until every app serves its new
    // version. All of it together gets `timeoutMs`, a real deadline.
    const interval = Math.min(PROBE_INTERVAL_MS, Math.max(1, timeoutMs));
    let reloadFailure: string | undefined;
    const confirm = Effect.gen(function* () {
      const reloadOnce = box("reload", apiScript(stateDir, "POST", "/reload"), {
        timeoutMs: (API_TIMEOUT_SECONDS + 10) * 1000,
      }).pipe(
        Effect.as(undefined),
        Effect.catch((error) => Effect.succeed(messageOf(error))),
      );
      reloadFailure = yield* reloadOnce;
      while (reloadFailure !== undefined) {
        yield* Effect.sleep(Duration.millis(interval));
        reloadFailure = yield* reloadOnce;
      }
      let why = yield* probeOnce;
      while (why !== undefined) {
        yield* Effect.sleep(Duration.millis(interval));
        why = yield* probeOnce;
      }
      return undefined as string | undefined;
    });
    let lastWhy = "no answer";
    const outcome = yield* confirm.pipe(
      Effect.timeoutOrElse({
        duration: Duration.millis(timeoutMs),
        orElse: () =>
          reloadFailure !== undefined
            ? Effect.succeed(`the reload failed: ${reloadFailure}` as string | undefined)
            : probeOnce.pipe(
                Effect.timeoutOrElse({
                  duration: Duration.seconds(API_TIMEOUT_SECONDS + 10),
                  orElse: () =>
                    Effect.succeed("the operator API did not answer" as string | undefined),
                }),
                Effect.map((why) => {
                  lastWhy = why ?? "it answered only after the deadline";
                  return lastWhy as string | undefined;
                }),
              ),
      }),
    );

    if (outcome !== undefined) {
      // Put every swapped link back where it was (only if it still points at
      // this sync's release), so the box keeps serving what it served and the
      // next sync deploys and checks these apps again.
      const back: string[] = [];
      for (const one of prepared) {
        if (!deployed.includes(one.app.name)) continue;
        const name = one.app.name;
        const link = `${appsDir}/${name}`;
        const final = `${releasesDir}/${one.release}`;
        const was = previous.get(name);
        const temp = `${releasesDir}/.link-${name}-${yield* nonce}`;
        const restore =
          was === undefined
            ? `rm -f ${quote(link)}`
            : `ln -s ${quote(`${releasesDir}/${was}`)} ${quote(temp)} && mv -T ${quote(temp)} ${quote(link)}`;
        yield* box(
          "rollback",
          `if [ "$(readlink -- ${quote(link)} 2>/dev/null || true)" = ${quote(final)} ]; then ${restore}; fi`,
          { app: name },
        ).pipe(Effect.ignore);
        back.push(was === undefined ? `${name} (removed)` : `${name} → ${was}`);
      }
      if (back.length > 0) {
        yield* box("rollback", apiScript(stateDir, "POST", "/reload"), {
          timeoutMs: (API_TIMEOUT_SECONDS + 10) * 1000,
        }).pipe(Effect.ignore);
      }
      return yield* failed({
        host,
        step: "probe",
        message:
          `The box did not serve the new version within ${timeoutMs} ms: ${outcome}. ` +
          (back.length > 0
            ? `Rolled back: ${back.join(", ")}; the next sync deploys and checks them again. `
            : "") +
          `The serve log says why a module failed to load.`,
      });
    }

    // Confirmed: record each deployed release as verified, then drop every
    // release of these apps except the new one and the one it replaced.
    for (const one of prepared) {
      if (!deployed.includes(one.app.name)) continue;
      const name = one.app.name;
      const marker = `${releasesDir}/.verified-${name}`;
      const keep = new Set(
        [one.release, previous.get(name)].filter((entry): entry is string => entry !== undefined),
      );
      const older = releaseEntries.filter((entry) => isReleaseOf(name, entry) && !keep.has(entry));
      yield* box(
        "cleanup",
        [
          "set -eu",
          `printf '%s\\n' ${quote(one.release)} > ${quote(`${marker}.new`)}`,
          `mv -f ${quote(`${marker}.new`)} ${quote(marker)}`,
          ...(older.length === 0
            ? []
            : [`rm -rf -- ${older.map((entry) => quote(`${releasesDir}/${entry}`)).join(" ")}`]),
        ].join("\n"),
        { app: name },
      );
    }

    return { deployed, unchanged, removed: removedNames };
  }).pipe(Effect.scoped);
