/**
 * The systemd unit that runs `sproutd serve`, and the shell steps that install
 * it, as pure functions of the install's settings.
 *
 * Every script here is built as text and run over SSH by `../Install.ts`, so
 * the install can be read, reviewed and tested without a box. The scripts are
 * POSIX `sh` with `set -eu`, are safe to run again, and print `key=value` lines
 * the installer parses; a script that cannot do its work writes the reason to
 * stderr and exits non-zero.
 *
 * @internal
 */

/** The name of the unit sproutd runs as. */
export const UNIT_NAME = "sproutd.service";

/** Where the unit file is written. */
export const UNIT_PATH = `/etc/systemd/system/${UNIT_NAME}`;

/** Where each release is unpacked: `/opt/sproutd/<version>`. */
export const INSTALL_DIR = "/opt/sproutd";

/** The release `sproutd serve` runs, a symlink to one folder under {@link INSTALL_DIR}. */
export const CURRENT_LINK = `${INSTALL_DIR}/current`;

/** The folder `sproutd serve` watches: only symlinks live here. */
export const APPS_DIR = "/srv/sproutd/apps";

/** Where each app's release folder lives, outside the watched folder. */
export const RELEASES_DIR = "/srv/sproutd/releases";

/** The apps' state, private to the `sproutd` user. */
export const DATA_DIR = "/var/lib/sproutd";

/** The system user the unit runs as. */
export const SERVICE_USER = "sproutd";

/** sproutd's own drain: the time a stopping daemon finishes in-flight work in. */
const DRAIN_MS = 10_000;

/** How long the supervisor waits past the drain for the process to be gone. */
const STOP_MARGIN_MS = 5_000;

/** sproutd's default `--shutdown-delay-ms`, when the install sets none. */
export const DEFAULT_SHUTDOWN_DELAY_MS = 5_000;

/** What the unit and the install steps are written from. */
export interface UnitOptions {
  /** The sproutd release installed under `/opt/sproutd/<version>`. */
  readonly version: string;
  /** The address `sproutd serve` listens on. */
  readonly listen: string;
  /** Further ports apps listen on, one per app. */
  readonly extraPorts: ReadonlyArray<number>;
  readonly memoryMb?: number | undefined;
  readonly cpuMs?: number | undefined;
  readonly wallMs?: number | undefined;
  readonly reapMs?: number | undefined;
  /** Passed as `--shutdown-delay-ms`; the unit's stop timeout covers it. */
  readonly shutdownDelayMs?: number | undefined;
  /** Passes `--experimental`. */
  readonly experimental?: boolean | undefined;
}

/** A single-quoted shell word, for a value interpolated into a script. */
export const quote = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;

/** Where the GitHub release of `version` keeps its Linux x86-64 tarball. */
export const releaseUrl = (version: string): string =>
  `https://github.com/sproutboat/sproutd/releases/download/v${version}/sproutd-${version}-linux-x64.tar.gz`;

/** The port `sproutd serve` listens on, out of `[HOST:]PORT`. */ export const listenPort = (
  listen: string,
): number => {
  const match = /:(\d{1,5})$/.exec(listen);
  return match === null ? 8787 : Number.parseInt(match[1]!, 10);
};

/** The host to probe `/ready` on: the listen address, or loopback for a wildcard one. */
export const probeHost = (listen: string): string => {
  const match = /^(.*):\d{1,5}$/.exec(listen);
  const host = match?.[1] ?? "";
  if (host === "" || host === "*" || host === "0.0.0.0" || host === "::" || host === "[::]") {
    return "127.0.0.1";
  }
  return host;
};

/**
 * The text of `/etc/systemd/system/sproutd.service`: sproutd as the `sproutd`
 * user, watching `/srv/sproutd/apps` and keeping its state in
 * `/var/lib/sproutd`, with a stop timeout that covers the shutdown delay plus
 * the drain plus a margin for the process to exit.
 */
export const renderUnit = (options: UnitOptions): string => {
  const args = [
    `${CURRENT_LINK}/sproutd`,
    "serve",
    APPS_DIR,
    "--data-dir",
    DATA_DIR,
    "-s",
    `http=${options.listen}`,
  ];
  if (options.memoryMb !== undefined) args.push("--memory-mb", String(options.memoryMb));
  if (options.cpuMs !== undefined) args.push("--cpu-ms", String(options.cpuMs));
  if (options.wallMs !== undefined) args.push("--wall-ms", String(options.wallMs));
  if (options.reapMs !== undefined) args.push("--reap-ms", String(options.reapMs));
  if (options.shutdownDelayMs !== undefined) {
    args.push("--shutdown-delay-ms", String(options.shutdownDelayMs));
  }
  if (options.experimental === true) args.push("--experimental");

  const stopSeconds = Math.ceil(
    ((options.shutdownDelayMs ?? DEFAULT_SHUTDOWN_DELAY_MS) + DRAIN_MS + STOP_MARGIN_MS) / 1000,
  );

  return [
    "[Unit]",
    "Description=sproutd, Workers and Durable Objects for the apps in " + APPS_DIR,
    "Documentation=https://github.com/sproutboat/sproutd",
    "After=network-online.target",
    "Wants=network-online.target",
    "",
    "[Service]",
    "Type=simple",
    `User=${SERVICE_USER}`,
    `Group=${SERVICE_USER}`,
    // The pool opens these on the box, not the unit: sproutd routes one port.
    ...(options.extraPorts.length > 0
      ? [`# Ports the pool opens for apps: ${options.extraPorts.join(" ")}`]
      : []),
    `ExecStart=${args.join(" ")}`,
    "Restart=on-failure",
    "RestartSec=2",
    `TimeoutStopSec=${stopSeconds}s`,
    "",
    "[Install]",
    "WantedBy=multi-user.target",
    "",
  ].join("\n");
};

/** `sudo -n ` when the SSH user is not root, so every privileged step can be written once. */
const as = (sudo: boolean): string => (sudo ? "sudo -n " : "");

/**
 * What the box is, before anything is created: `uname`, systemd, and the
 * `curl` and `sha256sum` the release download and its check need.
 */
export const probeScript = (): string =>
  [
    "set -eu",
    `printf 'uname=%s\\n' "$(uname -sm 2>/dev/null || echo unknown)"`,
    `if command -v systemctl >/dev/null 2>&1; then echo systemctl=yes; else echo systemctl=no; fi`,
    `if [ -d /run/systemd/system ]; then echo systemd=running; else echo systemd=absent; fi`,
    `if command -v curl >/dev/null 2>&1; then echo curl=yes; else echo curl=no; fi`,
    `if command -v sha256sum >/dev/null 2>&1; then echo sha256sum=yes; else echo sha256sum=no; fi`,
    `if command -v tar >/dev/null 2>&1; then echo tar=yes; else echo tar=no; fi`,
    `if [ "$(id -u)" = "0" ]; then echo privilege=root; elif sudo -n true </dev/null 2>/dev/null; then echo privilege=sudo; else echo privilege=none; fi`,
    "",
  ].join("\n");

/**
 * Downloads the release tarball into a temp file on the box and prints its
 * path and SHA-256. Writes nothing outside that temp file, so a release whose
 * checksum is refused leaves no install behind.
 */
export const downloadScript = (input: { readonly url: string }): string =>
  [
    "set -eu",
    `tmp="$(mktemp)"`,
    `if ! curl -fsSL --retry 3 --retry-delay 1 --connect-timeout 15 -o "$tmp" ${quote(input.url)}; then`,
    `  rm -f "$tmp"`,
    `  echo download=failed >&2`,
    `  exit 1`,
    `fi`,
    `printf 'path=%s\\n' "$tmp"`,
    `printf 'sha256=%s\\n' "$(sha256sum "$tmp" | cut -d' ' -f1)"`,
    "",
  ].join("\n");

/** What {@link installScript} writes and where it runs. */
export interface InstallScriptOptions {
  /** The release to unpack and point `/opt/sproutd/current` at. */
  readonly version: string;
  /** The tarball {@link downloadScript} left on the box. */
  readonly tarball: string;
  /** The SHA-256 the tarball was checked against, kept beside the unpacked release. */
  readonly checksum: string;
  /** The unit file's text, from {@link renderUnit}. */
  readonly unit: string;
  /** The host and port to probe `/ready` on after the service is started. */
  readonly probeHost: string;
  readonly port: number;
  /** Prefix privileged commands with `sudo -n`. */
  readonly sudo: boolean;
  /** How long to wait for `/ready` before giving up, in seconds. */
  readonly readyTimeoutSeconds?: number;
}

/**
 * The one reconcile step: unpack the release if that version is not installed
 * yet, create the user and the folders, write the unit when its text changed,
 * point `current` at the release, start or restart the service when something
 * changed (never when nothing did), keep the release that ran before beside the
 * new one, and wait for `GET /ready`.
 */
export const installScript = (options: InstallScriptOptions): string => {
  const root = as(options.sudo);
  const release = `${INSTALL_DIR}/${options.version}`;
  const timeout = options.readyTimeoutSeconds ?? 60;
  return [
    "set -eu",
    `prev="$(readlink ${CURRENT_LINK} 2>/dev/null || true)"`,
    `active="$(systemctl is-active ${UNIT_NAME} 2>/dev/null || true)"`,
    "",
    "# the release: unpacked once per version, checked into place atomically",
    `V=${quote(release)}`,
    `reinstalled=0`,
    `if [ ! -x "$V/sproutd" ] || [ "$(cat "$V/.sha256" 2>/dev/null || true)" != ${quote(options.checksum)} ]; then`,
    `  tmp="$V.new"`,
    `  ${root}rm -rf "$tmp"`,
    `  ${root}mkdir -p "$tmp"`,
    `  ${root}tar -xzf ${quote(options.tarball)} -C "$tmp"`,
    `  if [ ! -x "$tmp/sproutd" ]; then`,
    `    inner="$(find "$tmp" -mindepth 1 -maxdepth 2 -type f -name sproutd | head -n 1)"`,
    `    if [ -n "$inner" ]; then ${root}cp -a "$(dirname "$inner")/." "$tmp/"; fi`,
    `  fi`,
    `  if [ ! -f "$tmp/sproutd" ]; then`,
    `    echo "the release tarball has no sproutd executable" >&2`,
    `    ${root}rm -rf "$tmp"`,
    `    exit 1`,
    `  fi`,
    `  ${root}chmod 0755 "$tmp" "$tmp/sproutd"`,
    `  printf '%s\\n' ${quote(options.checksum)} | ${root}tee "$tmp/.sha256" >/dev/null`,
    `  ${root}rm -rf "$V"`,
    `  ${root}mv -T "$tmp" "$V"`,
    `  reinstalled=1`,
    `fi`,
    `rm -f ${quote(options.tarball)}`,
    "",
    "# the user and the folders: only symlinks live in the watched folder",
    `if ! id -u ${SERVICE_USER} >/dev/null 2>&1; then`,
    `  if command -v useradd >/dev/null 2>&1; then`,
    `    ${root}useradd --system --user-group --home-dir ${DATA_DIR} --shell /usr/sbin/nologin ${SERVICE_USER}`,
    `  else`,
    `    ${root}adduser --system --group --home ${DATA_DIR} --shell /usr/sbin/nologin --no-create-home ${SERVICE_USER}`,
    `  fi`,
    `fi`,
    `${root}install -d -m 0755 -o ${SERVICE_USER} -g ${SERVICE_USER} ${APPS_DIR} ${RELEASES_DIR}`,
    `${root}install -d -m 0700 -o ${SERVICE_USER} -g ${SERVICE_USER} ${DATA_DIR}`,
    "",
    "# the unit: rewritten only when its text changes",
    `unit="$(mktemp)"`,
    `trap 'rm -f "$unit"' EXIT`,
    `cat > "$unit" <<'SPROUTD_UNIT'`,
    options.unit,
    "SPROUTD_UNIT",
    `unit_changed=0`,
    `new_hash="$(sha256sum "$unit" | cut -d' ' -f1)"`,
    `old_hash="$(sha256sum ${UNIT_PATH} 2>/dev/null | cut -d' ' -f1 || true)"`,
    `if [ "$new_hash" != "$old_hash" ]; then`,
    `  ${root}install -m 0644 "$unit" ${UNIT_PATH}`,
    `  unit_changed=1`,
    `fi`,
    "",
    "# the live release, and exactly one restart when anything changed",
    `if [ "$prev" != "$V" ]; then`,
    `  ${root}ln -sfn "$V" "${INSTALL_DIR}/.current.new"`,
    `  ${root}mv -T "${INSTALL_DIR}/.current.new" ${CURRENT_LINK}`,
    `fi`,
    `if [ "$unit_changed" = 1 ]; then ${root}systemctl daemon-reload; fi`,
    `${root}systemctl enable ${UNIT_NAME} >/dev/null 2>&1 || true`,
    `restarted=no`,
    `if [ "$active" != "active" ] || [ "$unit_changed" = 1 ] || [ "$reinstalled" = 1 ] || [ "$prev" != "$V" ]; then`,
    `  ${root}systemctl restart ${UNIT_NAME}`,
    `  restarted=yes`,
    `fi`,
    "",
    "# keep the release that ran before (one rollback) and the new one; drop the rest",
    `for dir in ${INSTALL_DIR}/*; do`,
    `  if [ ! -d "$dir" ] || [ -L "$dir" ]; then continue; fi`,
    `  if [ "$dir" = "$V" ] || [ "$dir" = "$prev" ]; then continue; fi`,
    `  ${root}rm -rf "$dir"`,
    `done`,
    "",
    "# /ready, on the loopback unless the listen address says otherwise",
    `i=0`,
    `while [ "$i" -lt ${timeout} ]; do`,
    `  if curl -fsS --max-time 2 -o /dev/null "http://${options.probeHost}:${options.port}/ready" 2>/dev/null; then`,
    `    echo ready=1`,
    `    echo restarted=$restarted`,
    `    exit 0`,
    `  fi`,
    `  i=$((i + 1))`,
    `  sleep 1`,
    `done`,
    `${root}journalctl -u ${UNIT_NAME} -n 30 --no-pager 1>&2 || true`,
    `echo "sproutd did not answer GET /ready on port ${options.port} within ${timeout}s" >&2`,
    `exit 1`,
    "",
  ].join("\n");
};

/**
 * Stops and removes the install. Every step is guarded, so deleting an install
 * that is partly or wholly gone is not an error; the apps' data is removed only
 * when `retainData` is false, and the system user stays (it owns nothing else).
 */
export const deleteScript = (input: {
  readonly retainData: boolean;
  readonly sudo: boolean;
}): string => {
  const root = as(input.sudo);
  return [
    "set -eu",
    // Stop by name even when the unit file is gone: systemd still has the unit
    // loaded, and a service left running would keep its (now deleted) binary.
    `${root}systemctl stop ${UNIT_NAME} >/dev/null 2>&1 || true`,
    `${root}systemctl disable ${UNIT_NAME} >/dev/null 2>&1 || true`,
    `if [ -f ${UNIT_PATH} ]; then`,
    `  ${root}rm -f ${UNIT_PATH}`,
    `  ${root}systemctl daemon-reload >/dev/null 2>&1 || true`,
    `fi`,
    `${root}rm -rf ${INSTALL_DIR} ${APPS_DIR} ${RELEASES_DIR}`,
    ...(input.retainData ? [] : [`${root}rm -rf ${DATA_DIR}`]),
    `echo deleted=1`,
    "",
  ].join("\n");
};
