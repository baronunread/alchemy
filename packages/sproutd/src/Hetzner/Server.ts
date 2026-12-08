import * as Hetzner from "@alchemy.run/hetzner";
import type { PoolHost } from "@alchemy.run/workerd";
import type { Input } from "alchemy/Input";
import type { Stack } from "alchemy/Stack";
import * as Effect from "effect/Effect";
import type * as Layer from "effect/Layer";
import type * as Redacted from "effect/Redacted";
import { firewallRules, portOutsideFirewall } from "../internal/Firewall.ts";
import { makeSproutdPool, type SproutdPoolSettings } from "../internal/PoolHost.ts";
import type { Providers } from "../Providers.ts";

/** What `SproutdHetzner.Server` takes beside the settings every sproutd pool has. */
export interface ServerOptions extends SproutdPoolSettings {
  /**
   * Server type. `cax` types are arm64, which sproutd does not run on yet.
   *
   * Hetzner sells capacity per type and location, and the cheapest types sell
   * out: `cx23` is the default because it is the cheapest x86 type, but it is
   * often not orderable in `nbg1`, `fsn1` or `hel1`. When the type you name is
   * out of stock there, the deploy fails with `Hetzner.ServerTypeUnavailable`
   * naming the type and location; it does not fall back to a pricier type.
   *
   * @default "cx23"
   */
  serverType?: string;
  /**
   * Location of the Server.
   * @default "nbg1"
   */
  location?: string;
  /**
   * Labels put on the Server, its Firewall and its deploy SSH key, beside
   * Alchemy's own ownership labels, so they can be found by a label selector.
   */
  labels?: Record<string, string>;
  /** Limits who may reach SSH. */
  firewall?: {
    /**
     * CIDR ranges allowed to reach SSH, such as the deploy machine's address
     * as `"198.51.100.7/32"`. Without it SSH is open to the world, since the
     * pool cannot know where every later deploy runs from.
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
 * The Server's SSH host key is not known until it is first reached, so the
 * first deploy records the key it presents (trust on first use) in the
 * install's state, and every later deploy, the apps' and the destroy refuse a
 * Server that presents another one with `Sproutd.HostKeyMismatch`.
 *
 * Each Worker listens on a port of its own, open on the Server's public
 * address in plain HTTP, and its `url` names the Server. The Server's
 * Firewall opens SSH, the range the pool picks Workers' ports from
 * (20000-39999) and sproutd's hostname listener (8787), and
 * nothing else: narrower than the workerd pool, which opens every port but
 * its cluster port. Put a load balancer in front for TLS.
 *
 * ### Limiting SSH to the deploy machine
 * **Example:** SSH only from one address
 * ```typescript
 * export const Default = SproutdHetzner.Server("Default", {
 *   firewall: { sshFrom: ["198.51.100.7/32"] },
 * });
 * ```
 *
 * ### Running Workers on Hetzner
 * **Example:** One Server for every Worker of the Stack
 * ```typescript
 * export const Default = SproutdHetzner.Server("Default", {
 *   serverType: "cpx22",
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
    // The Firewall is declared before the pool knows its Workers, so it opens
    // the range the pool picks ports from: a port outside it is refused.
    checkPort: portOutsideFirewall,
    box: () =>
      Effect.gen(function* () {
        const firewall = yield* Hetzner.Firewall(`${id}Firewall`, {
          rules: firewallRules({ sshFrom: options.firewall?.sshFrom }),
          ...(options.labels === undefined ? {} : { labels: options.labels }),
        });
        const server = yield* Hetzner.Server(`${id}Box`, {
          serverType: options.serverType ?? "cx23",
          image: "ubuntu-24.04",
          location: options.location ?? "nbg1",
          // IPv4 deploys over SSH and serves the Workers; IPv6 would only spend an address.
          enableIpv6: false,
          firewalls: [firewall],
          ...(options.labels === undefined ? {} : { labels: options.labels }),
        });
        return {
          host: server.ipv4 as unknown as string,
          user: "root",
          privateKey: server.privateKey as unknown as Input<Redacted.Redacted<string>>,
          // The Server is this stack's: deleted with it, it stops answering.
          ownsBox: true,
        };
      }),
  });
