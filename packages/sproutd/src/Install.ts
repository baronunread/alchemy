import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import type * as Redacted from "effect/Redacted";
import { notImplemented } from "./internal/Stub.ts";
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

/**
 * sproutd installed on a Linux x86-64 box over SSH, as a systemd unit that
 * watches a folder of apps and hosts each one. Installing again with the same
 * settings changes nothing, and a new `version` is switched to with one
 * restart. Deleting it stops and removes sproutd, and keeps the apps' data
 * unless `retainData` is `false`.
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

/** The provider of {@link Install}. */
export const InstallProvider = () =>
  Provider.succeed(Install, {
    stables: ["unitName", "appsDir", "dataDir"],
    reconcile: () => Effect.die(notImplemented("Sproutd.Install reconcile")),
    // A delete of an install that is already gone is not an error.
    delete: () => Effect.void,
  });
