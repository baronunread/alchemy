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
}

/**
 * Run a sproutd pool on any Linux x86-64 box with systemd that you can reach
 * over SSH. The pool installs sproutd on it and hot-deploys every Worker
 * given the pool. The pool does not manage the box or its firewall. It is one
 * box, and sproutd's open mode runs code you trust: it is not a sandbox.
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
 * @product sproutd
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
      }),
  });
