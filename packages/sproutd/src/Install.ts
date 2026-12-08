import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Stack } from "alchemy/Stack";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Redacted from "effect/Redacted";
import type * as Scope from "effect/Scope";
import { type BoxSsh, openBoxSsh, openBoxSshForDelete, reachabilityOf } from "./internal/BoxSsh.ts";
import {
  BoxClaimed,
  ChecksumError,
  HostKeyMismatch,
  InstallFailed,
  PrivilegeRequired,
  UnsupportedBox,
} from "./internal/Errors.ts";
import * as Unit from "./internal/Unit.ts";
import type { Providers } from "./Providers.ts";

/** The resource limits sproutd applies to every app it hosts. */
export interface AppLimits {
  /** Memory an app may use, in MiB. */
  memoryMb?: number | undefined;
  /** CPU time one request may use, in milliseconds. */
  cpuMs?: number | undefined;
  /** Wall-clock time one request may take, in milliseconds. */
  wallMs?: number | undefined;
  /** How long an idle app keeps its memory before sproutd reclaims it, in milliseconds. */
  reapMs?: number | undefined;
}

/** What {@link Install} takes. */
export interface InstallProps {
  /** The box's address: a host name or an IP address. */
  host: string;
  /**
   * The SSH user. It must be root or have passwordless `sudo`: the install
   * creates a system user and a systemd unit.
   * @default "root"
   */
  user?: string;
  /** The user's private key, in PEM. */
  privateKey: Redacted.Redacted<string>;
  /**
   * The box's SSH host key, `"<type> <base64>"` as `ssh-keyscan` or
   * `/etc/ssh/ssh_host_ed25519_key.pub` prints it. When it is unset, the key
   * the box presents on the first deploy is recorded in this resource's state
   * (trust on first use), and every later deploy and the delete refuse a box
   * that presents another one with `Sproutd.HostKeyMismatch`.
   */
  hostKey?: string;
  /** The sproutd release to install, as a date version such as `"2026.12.22"`. */
  version: string;
  /**
   * The SHA-256 of the release tarball. Defaults to the one pinned in this
   * package for `version`; a version with none pinned is refused.
   */
  checksum?: string;
  /**
   * Where to download the release from, in place of the GitHub release of
   * `version`: a URL the box can reach.
   */
  source?: string;
  /**
   * The address `sproutd serve` listens on.
   * @default "*:8787"
   */
  listen?: string;
  /** Further ports apps listen on, one per app. */
  extraPorts?: number[];
  /** The limits applied to every app. */
  limits?: AppLimits;
  /** How long a stopping sproutd keeps serving before it drains, in milliseconds. */
  shutdownDelayMs?: number;
  /** Start `sproutd serve` with `--experimental`, for service, assets and Analytics Engine bindings. */
  experimental?: boolean;
  /**
   * Keep the apps' data under `/var/lib/sproutd` when the install is deleted.
   * @default true
   */
  retainData?: boolean;
  /**
   * Whether this stack creates the box and deletes it with the install (a
   * pool Layer that creates its Server sets it). A box that does not answer
   * SSH at delete time is then taken as gone with its Server. Otherwise only
   * a name that no longer resolves counts as gone, and a timeout fails the
   * delete with `Sproutd.BoxUnreachable` (`SPROUTD_DELETE_UNREACHABLE=1`
   * drops the state row anyway).
   * @default false
   */
  ownsBox?: boolean;
}

/** What {@link Install} produces. */
export interface InstallAttributes {
  /** The sproutd release that is installed. */
  version: string;
  /** The systemd unit that runs it. */
  unitName: string;
  /** The folder `sproutd serve` watches: only symlinks live here. */
  appsDir: string;
  /** The folder the apps' data is kept in. */
  dataDir: string;
  /** The box's SSH host key, `"<type> <base64>"`: pinned for every later deploy and the delete. */
  hostKey: string;
  /**
   * The pool that claims the box, `<stack>/<stage>/<id>`, as written to
   * `/opt/sproutd/.owner`: one box hosts one pool.
   */
  owner: string;
}

/** The resource type of {@link Install}. */
export interface Install extends Resource<
  "Sproutd.Install",
  InstallProps,
  InstallAttributes,
  never,
  Providers
> {}

/**
 * The SHA-256 of each released sproutd tarball, by version, pinned in source,
 * as the workerd pool pins its workerd release. An unknown version is refused,
 * never skipped. Empty until the first release.
 */
export const SPROUTD_CHECKSUMS: Readonly<Record<string, string>> = {};

/** The listen address `sproutd serve` gets when {@link InstallProps.listen} is not set. */
const DEFAULT_LISTEN = "*:8787";

/** A release version: a folder name under `/opt/sproutd`, so it stays a single safe path segment. */
const VERSION = /^[0-9A-Za-z][0-9A-Za-z._-]{0,63}$/;

/** A SHA-256, in the hex `sha256sum` prints. */
const SHA256 = /^[0-9a-f]{64}$/;

const userOf = (props: InstallProps): string => props.user ?? "root";

const privateKeyOf = (props: InstallProps): string =>
  Redacted.isRedacted(props.privateKey)
    ? Redacted.value(props.privateKey)
    : String(props.privateKey as unknown);

/** The `key=value` lines a script prints, as an object. A repeat keeps the last. */
const valuesOf = (stdout: string): Record<string, string> => {
  const values: Record<string, string> = {};
  for (const line of stdout.split("\n")) {
    const at = line.indexOf("=");
    if (at > 0) values[line.slice(0, at).trim()] = line.slice(at + 1).trim();
  }
  return values;
};

/** The last `count` non-empty lines of `text`, for an error or a journal. */
const tail = (text: string, count: number): string =>
  text
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0)
    .slice(-count)
    .join("\n");

/** What a step reports when SSH itself could not run it. */
const sshFailure = (
  error: { readonly host?: string | undefined; readonly stderr?: string | undefined },
  step: string,
): InstallFailed =>
  new InstallFailed({
    host: error.host ?? "unknown",
    step,
    journal: error.stderr === undefined ? undefined : tail(error.stderr, 30) || undefined,
    message: `${step} failed over SSH${error.stderr === undefined ? "" : `: ${tail(error.stderr, 3)}`}`,
  });

/** How long one SSH step may take before its session is stopped. */
const STEP_TIMEOUT_MS = 120_000;
/** The install step: an unpack, a restart, `/ready`, and a rollback when it fails. */
const INSTALL_TIMEOUT_MS = 600_000;

/** The box's answers to {@link Unit.probeScript}. */
interface BoxProbe {
  readonly uname: string;
  readonly sudo: boolean;
}

/**
 * The box as the unit needs it: Linux x86_64 with systemd, `curl`,
 * `sha256sum`, `tar` and `flock`, and an SSH user that is root or may
 * `sudo -n`. Runs before anything is written.
 */
const probeBox = (ssh: BoxSsh, host: string, user: string) =>
  Effect.gen(function* () {
    const result = yield* ssh
      .run(Unit.probeScript(), { timeoutMs: STEP_TIMEOUT_MS })
      .pipe(Effect.mapError((error) => sshFailure(error, "check the box")));
    const probe = valuesOf(result.stdout);
    if (probe.uname !== "Linux x86_64") {
      return yield* new UnsupportedBox({
        host,
        platform: probe.uname,
        message:
          `sproutd installs only on Linux x86_64 (the box reports '${probe.uname}'). ` +
          `64-bit ARM is not supported yet.`,
      });
    }
    if (probe.systemctl !== "yes" || probe.systemd !== "running") {
      return yield* new UnsupportedBox({
        host,
        platform: probe.uname,
        message:
          `sproutd runs as a systemd unit, and '${host}' has no running systemd ` +
          `(systemctl ${probe.systemctl === "yes" ? "is installed" : "is missing"}, ` +
          `/run/systemd/system ${probe.systemd === "running" ? "exists" : "is missing"}).`,
      });
    }
    const missing = ["curl", "sha256sum", "tar", "flock"].filter((tool) => probe[tool] !== "yes");
    if (missing.length > 0) {
      return yield* new InstallFailed({
        host,
        step: "check the box",
        message:
          `'${host}' is missing ${missing.join(", ")}, which the install needs to download, ` +
          `verify and unpack the release one reconcile at a time. Install it, then deploy again.`,
      });
    }
    if (probe.privilege !== "root" && probe.privilege !== "sudo") {
      return yield* new PrivilegeRequired({
        host,
        user,
        message:
          `SSH user '${user}' on '${host}' is neither root nor allowed passwordless sudo ` +
          `(\`sudo -n true\` failed). The install creates the 'sproutd' system user, its ` +
          `folders and a systemd unit.`,
      });
    }
    return { uname: probe.uname, sudo: probe.privilege === "sudo" } satisfies BoxProbe;
  });

/**
 * The release, on the box and checked: downloaded only when that version is
 * not unpacked yet, verified before anything else is written (and again just
 * before it is unpacked), and the unit started or restarted only when its
 * text or the live release changed. A release that does not answer `/ready`
 * is rolled back to the last one that did.
 */
const reconcileBox = Effect.fn(function* (input: {
  readonly ssh: BoxSsh;
  readonly host: string;
  readonly user: string;
  readonly props: InstallProps;
  readonly version: string;
  readonly url: string;
  readonly checksum: string;
  readonly listen: string;
  readonly port: number;
  readonly extraPorts: ReadonlyArray<number>;
  readonly owner: string;
}) {
  const probe = yield* probeBox(input.ssh, input.host, input.user);

  const installed = yield* input.ssh
    .run(Unit.installedScript({ version: input.version, checksum: input.checksum }), {
      timeoutMs: STEP_TIMEOUT_MS,
    })
    .pipe(Effect.mapError((error) => sshFailure(error, "check the installed release")));

  let tarballPath = "";
  if (valuesOf(installed.stdout).installed !== "yes") {
    const download = yield* input.ssh
      .run(Unit.downloadScript({ url: input.url }), { timeoutMs: INSTALL_TIMEOUT_MS })
      .pipe(
        Effect.mapError(
          (error) =>
            new InstallFailed({
              host: input.host,
              step: "download",
              message: `could not download ${input.url} on '${input.host}': ${tail(error.stderr ?? error.message, 3)}`,
            }),
        ),
      );
    const tarball = valuesOf(download.stdout);
    const actual = tarball.sha256?.toLowerCase();
    if (tarball.path === undefined || tarball.path.length === 0) {
      return yield* new InstallFailed({
        host: input.host,
        step: "download",
        message: `the download of ${input.url} on '${input.host}' reported no file`,
      });
    }
    if (actual !== input.checksum) {
      yield* input.ssh
        .run(`rm -f ${Unit.quote(tarball.path)}`, { timeoutMs: STEP_TIMEOUT_MS })
        .pipe(Effect.ignore);
      return yield* new ChecksumError({
        artifact: "release",
        version: input.version,
        expected: input.checksum,
        actual,
        message:
          `The sproutd ${input.version} tarball at ${input.url} has SHA-256 ` +
          `'${actual ?? "unknown"}', not the pinned '${input.checksum}'. Nothing was installed.`,
      });
    }
    tarballPath = tarball.path;
  }

  const unit = Unit.renderUnit({
    version: input.version,
    listen: input.listen,
    extraPorts: input.extraPorts,
    memoryMb: input.props.limits?.memoryMb,
    cpuMs: input.props.limits?.cpuMs,
    wallMs: input.props.limits?.wallMs,
    reapMs: input.props.limits?.reapMs,
    shutdownDelayMs: input.props.shutdownDelayMs,
    experimental: input.props.experimental,
  });

  yield* input.ssh
    .run(
      Unit.installScript({
        version: input.version,
        tarball: tarballPath,
        checksum: input.checksum,
        unit,
        probeHost: Unit.probeHost(input.listen),
        port: input.port,
        sudo: probe.sudo,
        owner: input.owner,
      }),
      { timeoutMs: INSTALL_TIMEOUT_MS },
    )
    .pipe(
      Effect.mapError((error) => {
        const stderr = error.stderr ?? "";
        const said = valuesOf(stderr);
        if (said.owner_conflict !== undefined) {
          return new BoxClaimed({
            host: input.host,
            owner: said.owner_conflict,
            claimant: input.owner,
            message:
              `'${input.host}' is claimed by sproutd pool '${said.owner_conflict}', not '${input.owner}'. ` +
              `One box hosts one pool: each one owns the one sproutd.service and every app in the ` +
              `watched folder. Give this pool its own box. Nothing was changed.`,
          });
        }
        const rolledBackTo = said.rolled_back;
        const rollbackFailed = said.rollback_failed;
        const reason =
          tail(
            stderr
              .split("\n")
              .filter((line) => !/^(rolled_back|rollback_failed)=/.test(line))
              .join("\n"),
            1,
          ) || error.message;
        return new InstallFailed({
          host: input.host,
          step: `install sproutd ${input.version}`,
          journal: stderr === "" ? undefined : tail(stderr, 30) || undefined,
          rolledBackTo,
          message:
            rolledBackTo !== undefined
              ? `${reason}. Rolled back to sproutd ${rolledBackTo}, the last release that answered /ready, which is serving again.`
              : rollbackFailed !== undefined
                ? `${reason}. Rolling back to sproutd ${rollbackFailed} failed too: the box is not serving.`
                : reason,
        });
      }),
    );

  return {
    version: input.version,
    unitName: Unit.UNIT_NAME,
    appsDir: Unit.APPS_DIR,
    dataDir: Unit.DATA_DIR,
    hostKey: input.ssh.hostKey,
    owner: input.owner,
  } satisfies InstallAttributes;
});

/** An SSH session failure as the install's typed error; a changed host key stays a `HostKeyMismatch`. */
const openFailure = (host: string) => (error: { readonly _tag: string } & object) =>
  error instanceof HostKeyMismatch ? error : sshFailure(error as { stderr?: string }, "connect");

/**
 * Whether a delete may take a box `ssh` could not reach as gone, from its
 * stderr: a name that no longer resolves always; a timeout, no route or an
 * unreachable network only when the stack owns the box (`ownsBox`) or the
 * delete is forced. A refusal or a key never.
 */
export const boxIsGone = (
  stderr: string,
  options: { readonly ownsBox?: boolean; readonly force?: boolean } = {},
) => {
  const kind = reachabilityOf(stderr);
  return (
    kind === "gone" ||
    (kind === "unreachable" && (options.ownsBox === true || options.force === true))
  );
};

/**
 * sproutd installed on a Linux x86-64 box over SSH, as a systemd unit that
 * watches a folder of apps and hosts each one. Installing again with the same
 * settings changes nothing, and a new `version` is switched to with one
 * restart. Deleting it stops and removes sproutd, and keeps the apps' data
 * unless `retainData` is `false`.
 *
 * The install checks that the SSH user is root or has passwordless `sudo`, and
 * that the release tarball's SHA-256 is the pinned one, before it writes
 * anything. It never manages the box's firewall or anything else on it.
 *
 * The box's SSH host key is checked on every connection: pass `hostKey`, or
 * the key seen on the first deploy is kept in state and a box that presents
 * another one is refused with `Sproutd.HostKeyMismatch`. A release that does
 * not answer `/ready` is rolled back to the last one that did (its unit too),
 * and the deploy fails with `InstallFailed` naming that release in
 * `rolledBackTo`; the next deploy can fix it forward. The unit is hardened
 * for a box that is not ours: it may write only `/var/lib/sproutd`, sees no
 * home folders or devices, and holds no capability (only
 * `CAP_NET_BIND_SERVICE` for a port below 1024).
 *
 * sproutd's open mode runs code you trust. It is not a sandbox.
 *
 * ### Installing sproutd
 * **Example:** A box you already have
 * ```typescript
 * const install = yield* Sproutd.Install("Box", {
 *   host: "203.0.113.10",
 *   privateKey: Redacted.make(key),
 *   version: "2026.12.22",
 * });
 * ```
 *
 * @resource
 * @product Install
 */
export const Install = Resource<Install>("Sproutd.Install");

/** The input of each lifecycle operation, as the provider contract types it. */
type ReconcileInput = Parameters<NonNullable<Provider.ProviderService<Install>["reconcile"]>>[0];
type DeleteInput = Parameters<NonNullable<Provider.ProviderService<Install>["delete"]>>[0];
type DiffInput = Parameters<NonNullable<Provider.ProviderService<Install>["diff"]>>[0];

/**
 * The provider of {@link Install}: reconcile, and delete, over SSH.
 *
 * @internal
 */
export const InstallProvider = () =>
  Provider.effect(
    Install,
    Effect.gen(function* () {
      const stack = yield* Stack;
      /** The pool an install claims its box for: stable across deploys of this resource. */
      const ownerOf = (id: string) =>
        `${stack.name}/${stack.stage}/${id}`.replace(/[\u0000-\u001f\u007f]/g, "");
      // The services the SSH session needs, taken once when the provider is
      // built: the lifecycle operations then require nothing themselves, and
      // the layer requires the stack's own services (as every provider does).
      const context = yield* Effect.context<
        | FileSystem.FileSystem
        | Path.Path
        | SecureRandom.SecureRandom
        | ChildProcessSpawner.ChildProcessSpawner
        | Scope.Scope
      >();

      const reconcile = Effect.fn(function* ({ id, news, output }: ReconcileInput) {
        const host = news.host;
        const version = news.version;
        const refuse = (message: string) => new InstallFailed({ host, step: "validate", message });
        if (!VERSION.test(version)) {
          return yield* refuse(
            `'${version}' is not a sproutd release version: use the release's date, ` +
              `such as "2026.12.22".`,
          );
        }
        const listen = news.listen ?? DEFAULT_LISTEN;
        const badListen = Unit.invalidListen(listen);
        if (badListen !== undefined) return yield* refuse(badListen);
        for (const [name, value] of [
          ["limits.memoryMb", news.limits?.memoryMb],
          ["limits.cpuMs", news.limits?.cpuMs],
          ["limits.wallMs", news.limits?.wallMs],
          ["limits.reapMs", news.limits?.reapMs],
          ["shutdownDelayMs", news.shutdownDelayMs],
        ] as const) {
          const bad = Unit.invalidCount(name, value);
          if (bad !== undefined) return yield* refuse(bad);
        }
        if (news.experimental !== undefined && typeof news.experimental !== "boolean") {
          return yield* refuse(
            `experimental is ${JSON.stringify(news.experimental)}, not a boolean.`,
          );
        }
        const port = Unit.listenPort(listen);
        const extraPorts = news.extraPorts ?? [];
        for (const extra of extraPorts) {
          if (!Number.isInteger(extra) || extra < 1 || extra > 65_535) {
            return yield* refuse(`extraPorts holds ${extra}, which is not a TCP port.`);
          }
        }
        if (extraPorts.includes(port)) {
          return yield* refuse(
            `extraPorts holds ${port}, which \`listen\` ('${listen}') already uses.`,
          );
        }
        const pinned = (
          news.checksum ??
          (Object.hasOwn(SPROUTD_CHECKSUMS, version) ? SPROUTD_CHECKSUMS[version] : undefined)
        )?.toLowerCase();
        if (pinned === undefined) {
          return yield* new ChecksumError({
            artifact: "release",
            version,
            message:
              `No SHA-256 is pinned for sproutd ${version}. Pass \`checksum\`, the release's ` +
              `published .sha256, so the box unpacks only the release this install expects.`,
          });
        }
        if (!SHA256.test(pinned)) {
          return yield* new ChecksumError({
            artifact: "release",
            version,
            expected: pinned,
            message: `The checksum for sproutd ${version} is not a SHA-256 in hex: '${pinned}'.`,
          });
        }
        const url = news.source ?? Unit.releaseUrl(version);
        const user = userOf(news);
        // An explicit key wins; otherwise the one recorded on the first deploy.
        const ssh = yield* openBoxSsh({
          host,
          user,
          privateKey: privateKeyOf(news),
          hostKey: news.hostKey ?? output?.hostKey,
        }).pipe(Effect.mapError(openFailure(host)));
        return yield* Effect.ensuring(
          reconcileBox({
            ssh,
            host,
            user,
            props: news,
            version,
            url,
            checksum: pinned,
            listen,
            port,
            extraPorts,
            owner: ownerOf(id),
          }),
          ssh.close,
        );
      });

      // A delete removes the install, or fails: a box that answers but cannot
      // be cleaned (a changed host key, a refused login, a failed script) keeps
      // its state row, so sproutd is never left running unseen. Only a box
      // whose name no longer resolves, or that does not answer and is deleted
      // with the stack (`ownsBox`), counts as already gone; any other box
      // that does not answer fails with `Sproutd.BoxUnreachable`. A box
      // another pool claims is left as it is.
      const remove = Effect.fn(function* ({ id, olds, output }: DeleteInput) {
        const props = olds as InstallProps | undefined;
        if (props === undefined) return;
        const host = props.host;
        const user = userOf(props);
        const ssh = yield* openBoxSshForDelete({
          host,
          user,
          privateKey: privateKeyOf(props),
          hostKey: props.hostKey ?? output?.hostKey,
          ownsBox: props.ownsBox,
        }).pipe(
          Effect.catchTag("Hetzner.SshError", (error) => Effect.fail(sshFailure(error, "connect"))),
        );
        if (ssh === undefined) return;
        const owner = output?.owner ?? ownerOf(id);
        return yield* Effect.ensuring(
          Effect.gen(function* () {
            const probe = yield* ssh
              .run(Unit.probeScript(), { timeoutMs: STEP_TIMEOUT_MS })
              .pipe(Effect.mapError((error) => sshFailure(error, "check the box")));
            const values = valuesOf(probe.stdout);
            if (values.privilege !== "root" && values.privilege !== "sudo") {
              return yield* new PrivilegeRequired({
                host,
                user,
                message:
                  `SSH user '${user}' on '${host}' is neither root nor allowed passwordless ` +
                  `sudo: sproutd's unit and folders cannot be removed.`,
              });
            }
            const deleted = yield* ssh
              .run(
                Unit.deleteScript({
                  retainData: props.retainData ?? true,
                  sudo: values.privilege === "sudo",
                  owner,
                }),
                { timeoutMs: STEP_TIMEOUT_MS },
              )
              .pipe(Effect.mapError((error) => sshFailure(error, "delete sproutd")));
            const foreign = valuesOf(deleted.stdout).foreign;
            if (foreign !== undefined) {
              yield* Effect.logWarning(
                `'${host}' is claimed by sproutd pool '${foreign}', not '${owner}': its sproutd was left as it is.`,
              );
            }
          }),
          ssh.close,
        );
      });

      return Install.Provider.of({
        stables: ["unitName", "appsDir", "dataDir", "owner"],
        // There is no API that lists sproutd installs on boxes we do not know
        // about: an empty list is the honest answer. State rows still delete.
        list: () => Effect.succeed([]),
        diff: Effect.fn(function* ({ news, olds, output }: DiffInput) {
          if (output === undefined) return undefined;
          if (!isResolved(news)) return undefined;
          const previous = olds as InstallProps | undefined;
          // Another box or another SSH user is another install: create it, then
          // remove the one that is being replaced.
          if (previous !== undefined && news.host !== previous.host) {
            return { action: "replace" } as const;
          }
          if (previous !== undefined && userOf(news) !== userOf(previous)) {
            return { action: "replace" } as const;
          }
          return undefined;
        }),
        reconcile: (input: ReconcileInput) => reconcile(input).pipe(Effect.provideContext(context)),
        delete: (input: DeleteInput) => remove(input).pipe(Effect.provideContext(context)),
      });
    }),
  );
