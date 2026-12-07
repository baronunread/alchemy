import type { PoolHost } from "@alchemy.run/workerd";
import type { Stack } from "alchemy/Stack";
import * as Effect from "effect/Effect";
import type * as Layer from "effect/Layer";
import type * as Redacted from "effect/Redacted";
import { makeSproutdPool, type SproutdPoolSettings } from "../internal/PoolHost.ts";
import type { Providers } from "../Providers.ts";

/** What `SproutdSsh.Host` takes beside the settings every sproutd pool has. */
export interface HostOptions extends SproutdPoolSettings {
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
   * The box's SSH host key, `"<type> <base64>"`, as `ssh-keyscan` or
   * `/etc/ssh/ssh_host_ed25519_key.pub` prints it. Every connection of the
   * pool, the install, the apps and the destroy, is checked against it; a
   * box that presents another one is refused with `Sproutd.HostKeyMismatch`
   * before anything runs on it. Left out, the first deploy records the key
   * the box presents (trust on first use) and every later one holds to it.
   */
  hostKey?: string;
}

/**
 * Run a sproutd pool on any Linux x86-64 box with systemd that you can reach
 * over SSH. The pool installs sproutd on it and hot-deploys every Worker
 * given the pool. The pool does not manage the box or its firewall: nothing
 * assumes it owns the box or its network, so open the Workers' ports (or put
 * a proxy in front) yourself. SSH is on port 22. It is one box, and
 * sproutd's open mode runs code you trust: it is not a sandbox.
 *
 * Give one box one pool: the pool owns the box's one sproutd and every app
 * in the folder it watches, so a second stack or stage on the same box
 * would remove the first one's apps, and destroying either removes sproutd.
 *
 * A pool on a box you have needs the release's checksum until it is pinned
 * in this package, and the kit's when it compiles with an unreleased one.
 *
 * ### Pinning the box's host key
 * **Example:** A box whose key you know
 * ```typescript
 * export const Default = SproutdSsh.Host("Default", {
 *   host: "203.0.113.10",
 *   privateKey: Redacted.make(key),
 *   hostKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI...",
 * });
 * ```
 *
 * ### Running an unreleased build
 * **Example:** A release and a kit from your own mirror
 * ```typescript
 * export const Default = SproutdSsh.Host("Default", {
 *   host: "203.0.113.10",
 *   user: "deploy",
 *   privateKey: Redacted.make(key),
 *   version: "2026.12.22",
 *   release: { source: "https://mirror.example/sproutd.tar.gz", checksum: releaseSha256 },
 *   kit: { source: "https://mirror.example/sproutd-kit.tar.gz", checksum: kitSha256 },
 * });
 * ```
 *
 * ### Running Workers on your own server
 * **Example:** A server you already have
 * ```typescript
 * export const Default = SproutdSsh.Host("Default", {
 *   host: "203.0.113.10",
 *   privateKey: Redacted.make(key),
 * });
 * ```
 *
 * @layer
 * @provides Workerd.PoolHost
 * @product Ssh
 */
export const Host = (
  id: string,
  options: HostOptions,
): Layer.Layer<PoolHost, never, Stack | Providers> =>
  makeSproutdPool({
    label: "SproutdSsh.Host",
    id,
    settings: options,
    box: () =>
      Effect.succeed({
        host: options.host,
        user: options.user ?? "root",
        privateKey: options.privateKey,
        ...(options.hostKey === undefined ? {} : { hostKey: options.hostKey }),
      }),
  });
