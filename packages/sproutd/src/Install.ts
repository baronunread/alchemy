import { type SshClient, openSshClient } from "@alchemy.run/hetzner/Ssh";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Redacted from "effect/Redacted";
import type * as Scope from "effect/Scope";
import {
  ChecksumError,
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

/** The box's answers to {@link Unit.probeScript}. */
interface BoxProbe {
  readonly uname: string;
  readonly sudo: boolean;
}

/**
 * The box as the unit needs it: Linux x86_64 with systemd, `curl`, `sha256sum`
 * and `tar`, and an SSH user that is root or may `sudo -n`. Runs before
 * anything is written.
 */
const probeBox = (ssh: SshClient, host: string, user: string) =>
  Effect.gen(function* () {
    const result = yield* ssh
      .exec(Unit.probeScript())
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
    const missing = ["curl", "sha256sum", "tar"].filter((tool) => probe[tool] !== "yes");
    if (missing.length > 0) {
      return yield* new InstallFailed({
        host,
        step: "check the box",
        message:
          `'${host}' is missing ${missing.join(", ")}, which the install needs to download ` +
          `and verify the release. Install it, then deploy again.`,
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
 * The release, on the box and checked: downloaded once, verified before
 * anything else is written, unpacked into `/opt/sproutd/<version>`, and the
 * unit started or restarted only when its text or the live release changed.
 */
const reconcileBox = Effect.fn(function* (input: {
  readonly ssh: SshClient;
  readonly host: string;
  readonly user: string;
  readonly props: InstallProps;
  readonly version: string;
  readonly url: string;
  readonly checksum: string;
  readonly listen: string;
  readonly port: number;
  readonly extraPorts: ReadonlyArray<number>;
}) {
  const probe = yield* probeBox(input.ssh, input.host, input.user);

  const download = yield* input.ssh.exec(Unit.downloadScript({ url: input.url })).pipe(
    Effect.mapError(
      (error) =>
        new InstallFailed({
          host: input.host,
          step: "download",
          message: `could not download ${input.url} on '${input.host}': ${tail(error.stderr ?? "", 3)}`,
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
    yield* input.ssh.exec(`rm -f ${Unit.quote(tarball.path)}`).pipe(Effect.ignore);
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
    .exec(
      Unit.installScript({
        version: input.version,
        tarball: tarball.path,
        checksum: input.checksum,
        unit,
        probeHost: Unit.probeHost(input.listen),
        port: input.port,
        sudo: probe.sudo,
      }),
    )
    .pipe(
      Effect.mapError(
        (error) =>
          new InstallFailed({
            host: input.host,
            step: `install sproutd ${input.version}`,
            journal: error.stderr === undefined ? undefined : tail(error.stderr, 30) || undefined,
            message: `${error.stderr === undefined ? "the install failed over SSH" : tail(error.stderr, 3)}`,
          }),
      ),
    );

  return {
    version: input.version,
    unitName: Unit.UNIT_NAME,
    appsDir: Unit.APPS_DIR,
    dataDir: Unit.DATA_DIR,
  } satisfies InstallAttributes;
});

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
 * @product sproutd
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
      // The services `openSshClient` needs, taken once when the provider is
      // built: the lifecycle operations then require nothing themselves, and
      // the layer requires the stack's own services (as every provider does).
      const context = yield* Effect.context<
        | FileSystem.FileSystem
        | Path.Path
        | SecureRandom.SecureRandom
        | ChildProcessSpawner.ChildProcessSpawner
        | Scope.Scope
      >();

      const reconcile = Effect.fn(function* ({ news }: ReconcileInput) {
        const host = news.host;
        const version = news.version;
        if (!VERSION.test(version)) {
          return yield* new InstallFailed({
            host,
            step: "validate",
            message:
              `'${version}' is not a sproutd release version: use the release's date, ` +
              `such as "2026.12.22".`,
          });
        }
        const listen = news.listen ?? DEFAULT_LISTEN;
        const port = Unit.listenPort(listen);
        const extraPorts = news.extraPorts ?? [];
        for (const extra of extraPorts) {
          if (!Number.isInteger(extra) || extra < 1 || extra > 65_535) {
            return yield* new InstallFailed({
              host,
              step: "validate",
              message: `extraPorts holds ${extra}, which is not a TCP port.`,
            });
          }
        }
        if (extraPorts.includes(port)) {
          return yield* new InstallFailed({
            host,
            step: "validate",
            message: `extraPorts holds ${port}, which \`listen\` ('${listen}') already uses.`,
          });
        }
        const pinned = (news.checksum ?? SPROUTD_CHECKSUMS[version])?.toLowerCase();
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
        const ssh = yield* openSshClient({
          host,
          user,
          privateKey: privateKeyOf(news),
        });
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
          }),
          ssh.close,
        );
      });

      // A delete of an install that is already gone is not an error: a box
      // that no longer answers SSH has nothing left to remove.
      const remove = Effect.fn(function* ({ olds }: DeleteInput) {
        const props = olds as InstallProps | undefined;
        if (props === undefined) return;
        const host = props.host;
        const user = userOf(props);
        const ssh = yield* openSshClient({
          host,
          user,
          privateKey: privateKeyOf(props),
        });
        return yield* Effect.ensuring(
          Effect.gen(function* () {
            const probe = yield* ssh.exec(Unit.probeScript()).pipe(Effect.option);
            if (Option.isNone(probe)) return;
            const values = valuesOf(probe.value.stdout);
            if (values.privilege !== "root" && values.privilege !== "sudo") {
              return yield* new PrivilegeRequired({
                host,
                user,
                message:
                  `SSH user '${user}' on '${host}' is neither root nor allowed passwordless ` +
                  `sudo: sproutd's unit and folders cannot be removed.`,
              });
            }
            yield* ssh
              .exec(
                Unit.deleteScript({
                  retainData: props.retainData ?? true,
                  sudo: values.privilege === "sudo",
                }),
              )
              .pipe(
                Effect.catch((error) =>
                  error.code === 255
                    ? Effect.void
                    : Effect.fail(sshFailure(error, "delete sproutd")),
                ),
              );
          }),
          ssh.close,
        );
      });

      return Install.Provider.of({
        stables: ["unitName", "appsDir", "dataDir"],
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
