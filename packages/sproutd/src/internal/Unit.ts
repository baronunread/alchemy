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

/**
 * Which pool claims the box: `<stack>/<stage>/<install id>`, root's. One box
 * hosts one pool (each owns every app in the watched folder and the one
 * unit), so an install or a sync for another pool is refused.
 */
export const OWNER_FILE = `${INSTALL_DIR}/.owner`;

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

/**
 * A listen address `sproutd serve` takes as `-s http=ADDR`: `[HOST:]PORT`,
 * where HOST is `*`, an IPv4 address, a bracketed IPv6 address or a host name.
 * Nothing else reaches the unit file or a shell.
 */
const LISTEN =
  /^(?:(\*|[0-9.]+|\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?):)?(\d{1,5})$/;

/** Why `listen` is not an address `sproutd serve` takes, or `undefined` when it is. */
export const invalidListen = (listen: string): string | undefined => {
  const match = LISTEN.exec(listen);
  if (match === null) {
    return `'${listen}' is not a listen address: use PORT, HOST:PORT, *:PORT or [IPv6]:PORT.`;
  }
  const port = Number.parseInt(match[2]!, 10);
  if (port < 1 || port > 65_535) return `'${listen}' has port ${port}, which is not a TCP port.`;
  return undefined;
};

/** The port `sproutd serve` listens on, out of `[HOST:]PORT`. */
export const listenPort = (listen: string): number => {
  const match = /(?:^|:)(\d{1,5})$/.exec(listen);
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

/** Why `value` cannot be a numeric flag of the unit, or `undefined` when it can. */
export const invalidCount = (name: string, value: unknown): string | undefined =>
  value === undefined || (typeof value === "number" && Number.isSafeInteger(value) && value >= 0)
    ? undefined
    : `${name} is ${JSON.stringify(value)}, which is not a whole number of zero or more.`;

/**
 * The confinement of `sproutd serve` on a box that is someone else's (BYOC):
 * open mode runs no per-app uid, Landlock, seccomp or cgroup of its own
 * (sproutd docs/operations.md section 11), so the unit is what keeps the
 * daemon and its apps off the rest of the box. Writable: the state directory
 * only. sproutd's own units (deploy/systemd) leave `UMask` alone, and so does
 * this one: the daemon sets the modes it needs itself.
 */
const hardening = (ports: ReadonlyArray<number>): string[] => {
  // A port below 1024 needs the one capability that binds it; nothing else does.
  const caps = ports.some((port) => port < 1024) ? "CAP_NET_BIND_SERVICE" : "";
  return [
    "NoNewPrivileges=yes",
    "ProtectSystem=strict",
    `ReadWritePaths=${DATA_DIR}`,
    "ProtectHome=yes",
    "PrivateTmp=yes",
    "PrivateDevices=yes",
    "ProtectKernelTunables=yes",
    "ProtectKernelModules=yes",
    "ProtectKernelLogs=yes",
    "ProtectControlGroups=yes",
    "ProtectClock=yes",
    "ProtectHostname=yes",
    "RestrictSUIDSGID=yes",
    "RestrictRealtime=yes",
    "LockPersonality=yes",
    "SystemCallArchitectures=native",
    ...(MEMORY_DENY_WRITE_EXECUTE ? ["MemoryDenyWriteExecute=yes"] : []),
    `CapabilityBoundingSet=${caps}`,
    `AmbientCapabilities=${caps}`,
    "LimitNOFILE=65536",
  ];
};

/**
 * Whether the unit sets `MemoryDenyWriteExecute=yes`. On: sproutd maps no
 * writable-and-executable memory (no `PROT_EXEC` in its source), and apps
 * the compile kit built (shared objects loaded with `dlopen`, mapped
 * read-execute) are served under it (plan 146 A6, and the A11 fixes run on a
 * boat VM). A compile on the box (`compile: "box"`) runs outside the unit.
 */
const MEMORY_DENY_WRITE_EXECUTE = true;

/**
 * The text of `/etc/systemd/system/sproutd.service`: sproutd as the `sproutd`
 * user, watching `/srv/sproutd/apps` and keeping its state in
 * `/var/lib/sproutd`, confined by {@link hardening}, with a stop timeout that
 * covers the shutdown delay plus the drain plus a margin for the process to
 * exit.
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
    ...hardening([listenPort(options.listen), ...options.extraPorts]),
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
 * `curl`, `sha256sum`, `tar` and `flock` the install needs.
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
    `if command -v flock >/dev/null 2>&1; then echo flock=yes; else echo flock=no; fi`,
    `if [ "$(id -u)" = "0" ]; then echo privilege=root; elif sudo -n true </dev/null 2>/dev/null; then echo privilege=sudo; else echo privilege=none; fi`,
    "",
  ].join("\n");

/**
 * Whether `version` is already unpacked with `checksum`: prints
 * `installed=yes` or `installed=no`, so a reconcile that changes nothing
 * downloads nothing.
 */
export const installedScript = (input: {
  readonly version: string;
  readonly checksum: string;
}): string =>
  [
    "set -eu",
    `V=${quote(`${INSTALL_DIR}/${input.version}`)}`,
    `if [ -x "$V/sproutd" ] && [ "$(cat "$V/.sha256" 2>/dev/null || true)" = ${quote(input.checksum)} ]; then echo installed=yes; else echo installed=no; fi`,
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
  /**
   * The tarball {@link downloadScript} left on the box, or `""` when
   * {@link installedScript} found the release already unpacked.
   */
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
  /** The pool claiming the box, written to {@link OWNER_FILE}; a box another pool claims is refused. */
  readonly owner: string;
}

/** The last release that answered `/ready`, and the unit and probe it answered with. */
const LAST_GOOD = `${INSTALL_DIR}/.last-good`;
const LAST_GOOD_UNIT = `${INSTALL_DIR}/.last-good.unit`;
const LAST_GOOD_PROBE = `${INSTALL_DIR}/.last-good.probe`;
/** The good release before the last one, kept so a failed app deploy can go back to it. */
const PREVIOUS_GOOD = `${INSTALL_DIR}/.previous-good`;
const PREVIOUS_GOOD_UNIT = `${INSTALL_DIR}/.previous-good.unit`;
const PREVIOUS_GOOD_PROBE = `${INSTALL_DIR}/.previous-good.probe`;
/** A release the apps were reverted away from, switched to again once its apps deploy. */
const PENDING = `${INSTALL_DIR}/.pending`;
const PENDING_UNIT = `${INSTALL_DIR}/.pending.unit`;
const PENDING_PROBE = `${INSTALL_DIR}/.pending.probe`;
/** Held while a reconcile runs, so two reconciles of one box never interleave. */
const LOCK = `${INSTALL_DIR}/.lock`;

/**
 * The one reconcile step, under a `flock` on the box: unpack the release if
 * that version is not installed yet (checking the tarball's SHA-256 again
 * first), create the user and the folders, write the unit when its text
 * changed, point `current` at the release, clear systemd's start limit and
 * start or restart the service when something changed (never when nothing
 * did), and wait for `GET /ready`.
 *
 * When `/ready` answers, the release, its unit and its probe become the last
 * good ones, and older releases are pruned: the new one and the previous good
 * one stay. When it does not, nothing is pruned, and the last good release and
 * unit are put back and restarted; the script prints `rolled_back=<version>`
 * (or `rollback_failed=<version>`) to stderr and exits non-zero.
 */
export const installScript = (options: InstallScriptOptions): string => {
  const root = as(options.sudo);
  const release = `${INSTALL_DIR}/${options.version}`;
  const timeout = options.readyTimeoutSeconds ?? 60;
  const probe = `http://${options.probeHost}:${options.port}/ready`;
  return [
    "set -eu",
    "",
    "# one reconcile at a time: a read-only descriptor is enough for flock",
    `${root}install -d -m 0755 ${INSTALL_DIR}`,
    `${root}touch ${LOCK}`,
    `exec 9< ${LOCK}`,
    `if ! flock -w 300 9; then echo "another install of sproutd is running on this box" >&2; exit 1; fi`,
    "",
    "# one pool per box: claim an unclaimed box, refuse one another pool claims",
    `owner=${quote(options.owner)}`,
    `seen="$(cat ${OWNER_FILE} 2>/dev/null || true)"`,
    `if [ -n "$seen" ] && [ "$seen" != "$owner" ]; then echo "owner_conflict=$seen" >&2; echo "the box is claimed by sproutd pool '$seen'" >&2; exit 1; fi`,
    `if [ "$seen" != "$owner" ]; then printf '%s\\n' "$owner" | ${root}tee ${OWNER_FILE}.new >/dev/null; ${root}mv -f ${OWNER_FILE}.new ${OWNER_FILE}; fi`,
    "",
    `V=${quote(release)}`,
    `tarball=${quote(options.tarball)}`,
    `unit="$(mktemp)"`,
    `trap 'rm -f "$unit"; if [ -n "$tarball" ]; then rm -f "$tarball"; fi' EXIT`,
    `prev="$(readlink ${CURRENT_LINK} 2>/dev/null || true)"`,
    `active="$(systemctl is-active ${UNIT_NAME} 2>/dev/null || true)"`,
    "",
    "# an install from before the last-good marker: the release it runs is the last good one",
    `if [ ! -f ${LAST_GOOD} ] && [ "$active" = active ] && [ -n "$prev" ] && [ -f ${UNIT_PATH} ]; then`,
    `  printf '%s\\n' "$prev" | ${root}tee ${LAST_GOOD} >/dev/null`,
    `  ${root}cp ${UNIT_PATH} ${LAST_GOOD_UNIT}`,
    `fi`,
    `good="$(cat ${LAST_GOOD} 2>/dev/null || true)"`,
    "",
    "# the release: unpacked once per version, checked into place atomically",
    `reinstalled=0`,
    `if [ ! -x "$V/sproutd" ] || [ "$(cat "$V/.sha256" 2>/dev/null || true)" != ${quote(options.checksum)} ]; then`,
    `  if [ -z "$tarball" ]; then echo "sproutd ${options.version} is not unpacked on the box, and no tarball was downloaded" >&2; exit 1; fi`,
    `  if ! printf '%s  %s\\n' ${quote(options.checksum)} "$tarball" | sha256sum -c - >/dev/null 2>&1; then`,
    `    echo "the downloaded tarball changed after its checksum was checked" >&2`,
    `    exit 1`,
    `  fi`,
    `  tmp="$V.new"`,
    `  ${root}rm -rf "$tmp"`,
    `  ${root}mkdir -p "$tmp"`,
    `  ${root}tar --no-same-owner -xzf "$tarball" -C "$tmp"`,
    `  if [ ! -x "$tmp/sproutd" ]; then`,
    `    inner="$(find "$tmp" -mindepth 1 -maxdepth 2 \\( -type f -o -type l \\) -name sproutd | head -n 1)"`,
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
    "",
    "# the user and the folders: only symlinks live in the watched folder",
    `if ! id -u ${SERVICE_USER} >/dev/null 2>&1; then`,
    `  if command -v useradd >/dev/null 2>&1; then`,
    `    ${root}useradd --system --user-group --home-dir ${DATA_DIR} --shell /usr/sbin/nologin ${SERVICE_USER}`,
    `  else`,
    `    ${root}adduser --system --group --home ${DATA_DIR} --shell /usr/sbin/nologin --no-create-home ${SERVICE_USER}`,
    `  fi`,
    `fi`,
    "# root writes the apps and releases folders, so they are root's: the daemon only reads them",
    `${root}install -d -m 0755 -o root -g ${SERVICE_USER} ${APPS_DIR} ${RELEASES_DIR}`,
    `${root}chown root:${SERVICE_USER} ${APPS_DIR} ${RELEASES_DIR}`,
    `${root}chmod 0755 ${APPS_DIR} ${RELEASES_DIR}`,
    `${root}install -d -m 0700 -o ${SERVICE_USER} -g ${SERVICE_USER} ${DATA_DIR}`,
    "",
    "# the unit: written from one quoted word (never a heredoc), replaced only when its text changes",
    `printf '%s' ${quote(options.unit)} > "$unit"`,
    `unit_changed=0`,
    `new_hash="$(sha256sum "$unit" | cut -d' ' -f1)"`,
    `old_hash="$(sha256sum ${UNIT_PATH} 2>/dev/null | cut -d' ' -f1 || true)"`,
    `if [ "$new_hash" != "$old_hash" ]; then`,
    `  ${root}install -m 0644 "$unit" ${UNIT_PATH}`,
    `  unit_changed=1`,
    `fi`,
    "",
    "# start or restart; a crash loop of an earlier release must not block this one",
    `start() {`,
    `  ${root}systemctl reset-failed ${UNIT_NAME} >/dev/null 2>&1 || true`,
    `  ${root}systemctl restart ${UNIT_NAME}`,
    `}`,
    `wait_ready() {`,
    `  i=0`,
    `  while [ "$i" -lt ${timeout} ]; do`,
    `    if curl -fsS --max-time 2 -o /dev/null "$1" 2>/dev/null; then return 0; fi`,
    `    i=$((i + 1))`,
    `    sleep 1`,
    `  done`,
    `  return 1`,
    `}`,
    `if [ "$prev" != "$V" ]; then`,
    `  ${root}ln -sfn "$V" "${INSTALL_DIR}/.current.new"`,
    `  ${root}mv -T "${INSTALL_DIR}/.current.new" ${CURRENT_LINK}`,
    `fi`,
    `if [ "$unit_changed" = 1 ]; then ${root}systemctl daemon-reload; fi`,
    `${root}systemctl enable ${UNIT_NAME} >/dev/null 2>&1 || true`,
    `restarted=no`,
    `started=1`,
    `if [ "$active" != "active" ] || [ "$unit_changed" = 1 ] || [ "$reinstalled" = 1 ] || [ "$prev" != "$V" ]; then`,
    `  restarted=yes`,
    `  if ! start; then started=0; fi`,
    `fi`,
    "",
    `probe=${quote(probe)}`,
    `if [ "$started" = 1 ] && wait_ready "$probe"; then`,
    `  # a switch keeps the release it replaced as the previous good one, for a revert`,
    `  if [ -n "$good" ] && [ "$good" != "$V" ] && [ -f ${LAST_GOOD_UNIT} ]; then`,
    `    printf '%s\\n' "$good" | ${root}tee ${PREVIOUS_GOOD} >/dev/null`,
    `    ${root}cp ${LAST_GOOD_UNIT} ${PREVIOUS_GOOD_UNIT}`,
    `    if [ -f ${LAST_GOOD_PROBE} ]; then ${root}cp ${LAST_GOOD_PROBE} ${PREVIOUS_GOOD_PROBE}; else printf '%s\\n' "$probe" | ${root}tee ${PREVIOUS_GOOD_PROBE} >/dev/null; fi`,
    `  fi`,
    `  ${root}rm -f ${PENDING} ${PENDING_UNIT} ${PENDING_PROBE}`,
    `  # the new last good release, its unit and its probe; then prune the rest`,
    `  printf '%s\\n' "$V" | ${root}tee ${LAST_GOOD} >/dev/null`,
    `  ${root}cp ${UNIT_PATH} ${LAST_GOOD_UNIT}`,
    `  printf '%s\\n' "$probe" | ${root}tee ${LAST_GOOD_PROBE} >/dev/null`,
    `  for dir in ${INSTALL_DIR}/*; do`,
    `    if [ ! -d "$dir" ] || [ -L "$dir" ]; then continue; fi`,
    `    if [ "$dir" = "$V" ] || [ "$dir" = "$good" ]; then continue; fi`,
    `    ${root}rm -rf "$dir"`,
    `  done`,
    `  echo ready=1`,
    `  echo restarted=$restarted`,
    `  exit 0`,
    `fi`,
    "",
    "# /ready did not answer: say why, then put the last good release and unit back",
    `${root}journalctl -u ${UNIT_NAME} -n 30 --no-pager 1>&2 || true`,
    `if [ "$started" = 1 ]; then`,
    `  echo "sproutd ${options.version} did not answer GET /ready on port ${options.port} within ${timeout}s" >&2`,
    `else`,
    `  echo "systemd could not start sproutd ${options.version}" >&2`,
    `fi`,
    `if [ -n "$good" ] && [ -x "$good/sproutd" ] && [ -f ${LAST_GOOD_UNIT} ] && { [ "$good" != "$V" ] || ! cmp -s ${LAST_GOOD_UNIT} ${UNIT_PATH}; }; then`,
    `  ${root}install -m 0644 ${LAST_GOOD_UNIT} ${UNIT_PATH}`,
    `  ${root}ln -sfn "$good" "${INSTALL_DIR}/.current.new"`,
    `  ${root}mv -T "${INSTALL_DIR}/.current.new" ${CURRENT_LINK}`,
    `  ${root}systemctl daemon-reload`,
    `  good_probe="$(cat ${LAST_GOOD_PROBE} 2>/dev/null || true)"`,
    `  if [ -z "$good_probe" ]; then good_probe="$probe"; fi`,
    `  if start && wait_ready "$good_probe"; then`,
    `    echo "rolled_back=$(basename "$good")" >&2`,
    `  else`,
    `    echo "rollback_failed=$(basename "$good")" >&2`,
    `  fi`,
    `fi`,
    `exit 1`,
    "",
  ].join("\n");
};

/** The lock, `restart` and `wait_ready` steps the revert and resume scripts share. */
const switchPrelude = (root: string, timeout: number): string[] => [
  "set -eu",
  `${root}install -d -m 0755 ${INSTALL_DIR}`,
  `${root}touch ${LOCK}`,
  `exec 9< ${LOCK}`,
  `if ! flock -w 300 9; then echo "another install of sproutd is running on this box" >&2; exit 1; fi`,
  `start() {`,
  `  ${root}systemctl reset-failed ${UNIT_NAME} >/dev/null 2>&1 || true`,
  `  ${root}systemctl restart ${UNIT_NAME}`,
  `}`,
  `wait_ready() {`,
  `  i=0`,
  `  while [ "$i" -lt ${timeout} ]; do`,
  `    if curl -fsS --max-time 2 -o /dev/null "$1" 2>/dev/null; then return 0; fi`,
  `    i=$((i + 1))`,
  `    sleep 1`,
  `  done`,
  `  return 1`,
  `}`,
  /** Point `current` at "$1" with unit file "$2", reload systemd and restart. */
  `switch_to() {`,
  `  ${root}install -m 0644 "$2" ${UNIT_PATH}`,
  `  ${root}ln -sfn "$1" "${INSTALL_DIR}/.current.new"`,
  `  ${root}mv -T "${INSTALL_DIR}/.current.new" ${CURRENT_LINK}`,
  `  ${root}systemctl daemon-reload`,
  `  start`,
  `}`,
  `cur="$(readlink ${CURRENT_LINK} 2>/dev/null || true)"`,
];

/**
 * Go back from `from` to `to`, the good release before it, after the apps
 * compiled for `from` failed to deploy: under the install's `flock`, the
 * release, its unit and its probe are kept as pending, the previous good
 * release and unit are put back and restarted, and `/ready` is awaited. It
 * prints `reverted=<to>` (or `revert=skipped` when the box no longer runs
 * `from`); a revert that cannot be done writes why to stderr and exits
 * non-zero. {@link resumeScript} switches to the pending release again.
 */
export const revertScript = (input: {
  readonly from: string;
  readonly to: string;
  readonly sudo: boolean;
  readonly readyTimeoutSeconds?: number;
}): string => {
  const root = as(input.sudo);
  const from = `${INSTALL_DIR}/${input.from}`;
  const to = `${INSTALL_DIR}/${input.to}`;
  return [
    ...switchPrelude(root, input.readyTimeoutSeconds ?? 60),
    `from=${quote(from)}`,
    `to=${quote(to)}`,
    `if [ "$cur" != "$from" ]; then echo revert=skipped; exit 0; fi`,
    `prev="$(cat ${PREVIOUS_GOOD} 2>/dev/null || true)"`,
    `if [ "$prev" != "$to" ] || [ ! -x "$to/sproutd" ] || [ ! -f ${PREVIOUS_GOOD_UNIT} ]; then`,
    `  echo "sproutd ${input.to} is not kept on the box as the previous good release: nothing to go back to" >&2`,
    `  exit 1`,
    `fi`,
    `printf '%s\\n' "$from" | ${root}tee ${PENDING} >/dev/null`,
    `${root}cp ${UNIT_PATH} ${PENDING_UNIT}`,
    `if [ -f ${LAST_GOOD_PROBE} ]; then ${root}cp ${LAST_GOOD_PROBE} ${PENDING_PROBE}; fi`,
    `probe="$(cat ${PREVIOUS_GOOD_PROBE} 2>/dev/null || cat ${LAST_GOOD_PROBE})"`,
    `if switch_to "$to" ${PREVIOUS_GOOD_UNIT} && wait_ready "$probe"; then`,
    `  printf '%s\\n' "$to" | ${root}tee ${LAST_GOOD} >/dev/null`,
    `  ${root}cp ${PREVIOUS_GOOD_UNIT} ${LAST_GOOD_UNIT}`,
    `  printf '%s\\n' "$probe" | ${root}tee ${LAST_GOOD_PROBE} >/dev/null`,
    `  echo "reverted=${input.to}"`,
    `  exit 0`,
    `fi`,
    `${root}journalctl -u ${UNIT_NAME} -n 30 --no-pager 1>&2 || true`,
    `echo "sproutd ${input.to} did not answer GET /ready after the revert" >&2`,
    `exit 1`,
    "",
  ].join("\n");
};

/**
 * Switch the box to `version` again when a revert left it pending (the box
 * runs an older release, `version` is unpacked, and its unit was kept):
 * under the install's `flock`, restart on it and await `/ready`. It prints
 * `resumed=<version>`, or `resume=none` when the box already runs it. When
 * the box runs another release and nothing is pending, it fails: the install
 * of `version` has to run first. A resumed release that does not answer is
 * put back to the one the box ran.
 */
export const resumeScript = (input: {
  readonly version: string;
  readonly sudo: boolean;
  readonly readyTimeoutSeconds?: number;
}): string => {
  const root = as(input.sudo);
  const release = `${INSTALL_DIR}/${input.version}`;
  return [
    ...switchPrelude(root, input.readyTimeoutSeconds ?? 60),
    `V=${quote(release)}`,
    `if [ "$cur" = "$V" ]; then echo resume=none; exit 0; fi`,
    `pending="$(cat ${PENDING} 2>/dev/null || true)"`,
    `if [ "$pending" != "$V" ] || [ ! -x "$V/sproutd" ] || [ ! -f ${PENDING_UNIT} ]; then`,
    `  echo "the box runs $(basename "$cur"), not sproutd ${input.version}, and no switch to it is pending: deploy the install of ${input.version} first" >&2`,
    `  exit 1`,
    `fi`,
    `good_unit="$(mktemp)"`,
    `trap 'rm -f "$good_unit"' EXIT`,
    `cp ${UNIT_PATH} "$good_unit"`,
    `good_probe="$(cat ${LAST_GOOD_PROBE} 2>/dev/null || true)"`,
    `probe="$(cat ${PENDING_PROBE} 2>/dev/null || echo "$good_probe")"`,
    `if switch_to "$V" ${PENDING_UNIT} && wait_ready "$probe"; then`,
    `  printf '%s\\n' "$cur" | ${root}tee ${PREVIOUS_GOOD} >/dev/null`,
    `  ${root}cp "$good_unit" ${PREVIOUS_GOOD_UNIT}`,
    `  printf '%s\\n' "$good_probe" | ${root}tee ${PREVIOUS_GOOD_PROBE} >/dev/null`,
    `  printf '%s\\n' "$V" | ${root}tee ${LAST_GOOD} >/dev/null`,
    `  ${root}cp ${PENDING_UNIT} ${LAST_GOOD_UNIT}`,
    `  printf '%s\\n' "$probe" | ${root}tee ${LAST_GOOD_PROBE} >/dev/null`,
    `  ${root}rm -f ${PENDING} ${PENDING_UNIT} ${PENDING_PROBE}`,
    `  echo "resumed=${input.version}"`,
    `  exit 0`,
    `fi`,
    `${root}journalctl -u ${UNIT_NAME} -n 30 --no-pager 1>&2 || true`,
    `echo "sproutd ${input.version} did not answer GET /ready; back on $(basename "$cur")" >&2`,
    `switch_to "$cur" "$good_unit" || true`,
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
  /**
   * The pool deleting; a box another pool claims is left as it is and
   * reported as `foreign=<owner>`. Unset, the claim is not checked.
   */
  readonly owner?: string | undefined;
}): string => {
  const root = as(input.sudo);
  return [
    "set -eu",
    ...(input.owner === undefined
      ? []
      : [
          `seen="$(cat ${OWNER_FILE} 2>/dev/null || true)"`,
          `if [ -n "$seen" ] && [ "$seen" != ${quote(input.owner)} ]; then printf 'foreign=%s\\n' "$seen"; exit 0; fi`,
        ]),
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
