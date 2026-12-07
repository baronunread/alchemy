import * as Hetzner from "@alchemy.run/hetzner";
import type { PoolHost } from "@alchemy.run/workerd";
import type { Input } from "alchemy/Input";
import type { Stack } from "alchemy/Stack";
import * as Effect from "effect/Effect";
import type * as Layer from "effect/Layer";
import type * as Redacted from "effect/Redacted";
import { makeSproutdPool, type SproutdPoolSettings } from "../internal/PoolHost.ts";
import type { Providers } from "../Providers.ts";

/** What `SproutdHetzner.Server` takes beside the settings every sproutd pool has. */
export interface ServerOptions extends SproutdPoolSettings {
  /**
   * Server type. `cax` types are arm64, which sproutd does not run on yet.
   * @default "cx23"
   */
  serverType?: string;
  /**
   * Location of the Server.
   * @default "nbg1"
   */
  location?: string;
  /** Limits who may reach SSH. */
  firewall?: {
    /**
     * CIDR ranges allowed to reach SSH. Without it SSH is open to the world.
     * @default ["0.0.0.0/0", "::/0"]
     */
    sshFrom?: string[];
  };
}

/**
 * Run a sproutd pool on one Hetzner Cloud Server: the pool creates the Server
 * and a Firewall, installs sproutd on it, and hot-deploys every Worker given
 * the pool. It is one box: there is no cluster, no replication and no
 * failover. sproutd's open mode runs code you trust and is not a sandbox.
 *
 * Each Worker listens on a port of its own, open on the Server's public
 * address in plain HTTP, and its `url` names the Server.
 *
 * ### Running Workers on Hetzner
 * **Example:** One Server for every Worker of the Stack
 * ```typescript
 * export const Default = SproutdHetzner.Server("Default", {
 *   serverType: "cx23",
 *   location: "nbg1",
 * });
 * ```
 *
 * @layer
 * @provides Workerd.PoolHost
 * @product Hetzner
 */
export const Server = (
  id: string,
  options: ServerOptions = {},
): Layer.Layer<PoolHost, never, Stack | Providers | Hetzner.Providers> =>
  makeSproutdPool<Hetzner.Providers>({
    label: "SproutdHetzner.Server",
    id,
    settings: options,
    box: () =>
      Effect.gen(function* () {
        // Only SSH is open for now: the Workers' ports are added once the pool knows them.
        const firewall = yield* Hetzner.Firewall(`${id}Firewall`, {
          rules: [
            {
              description: "SSH, which deploys sproutd and the apps",
              direction: "in" as const,
              protocol: "tcp" as const,
              port: "22",
              sourceIps: options.firewall?.sshFrom ?? ["0.0.0.0/0", "::/0"],
            },
          ],
        });
        const server = yield* Hetzner.Server(`${id}Box`, {
          serverType: options.serverType ?? "cx23",
          image: "ubuntu-24.04",
          location: options.location ?? "nbg1",
          // IPv4 deploys over SSH and serves the Workers; IPv6 would only spend an address.
          enableIpv6: false,
          firewalls: [firewall],
        });
        return {
          host: server.ipv4 as unknown as string,
          user: "root",
          privateKey: server.privateKey as unknown as Input<Redacted.Redacted<string>>,
        };
      }),
  });
