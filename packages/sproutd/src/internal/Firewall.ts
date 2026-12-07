/**
 * The inbound rules of the Firewall a sproutd pool puts in front of a box it
 * creates, as a pure function, so what is open can be read and tested
 * without a cloud.
 *
 * Narrower than the workerd Hetzner pool, which opens every port but its
 * cluster port: here SSH (from `sshFrom` when it is given), the range the
 * pool picks Workers' ports from, and the listener `sproutd serve` routes
 * hostnames on. Nothing else answers on the box.
 *
 * The rules cannot name each Worker's port: the Server, and so its
 * Firewall, is declared before the pool knows its Workers (a Worker's `url`
 * names the Server). So the Firewall opens the whole range the pool picks
 * ports from, and a Worker given a `port` outside it is refused.
 *
 * @internal
 */
import { PORT_BASE, PORT_RANGE } from "./Naming.ts";

/** The address `sproutd serve` listens on for hostname routing, as `Sproutd.Install` defaults it. */
export const LISTEN_PORT = 8787;

/** Anyone, over IPv4 and IPv6. */
export const ANYWHERE: ReadonlyArray<string> = ["0.0.0.0/0", "::/0"];

/** The first and last port a Worker of a pool with a firewall may listen on. */
export const WORKER_PORTS = { first: PORT_BASE, last: PORT_BASE + PORT_RANGE - 1 } as const;

/** One inbound TCP rule, in the shape `Hetzner.Firewall` takes. */
export interface InboundRule {
  readonly description: string;
  readonly direction: "in";
  readonly protocol: "tcp";
  readonly port: string;
  readonly sourceIps: string[];
}

/**
 * The rules: SSH from `sshFrom` (anywhere when it is not given), the
 * Workers' port range and the hostname listener from anywhere.
 */
export const firewallRules = (options: {
  readonly sshFrom?: ReadonlyArray<string> | undefined;
  readonly listenPort?: number | undefined;
}): InboundRule[] => {
  const sshFrom =
    options.sshFrom !== undefined && options.sshFrom.length > 0 ? options.sshFrom : ANYWHERE;
  return [
    {
      description: "SSH, which installs sproutd and ships the apps",
      direction: "in",
      protocol: "tcp",
      port: "22",
      sourceIps: [...sshFrom],
    },
    {
      description: "The ports the pool's Workers listen on",
      direction: "in",
      protocol: "tcp",
      port: `${WORKER_PORTS.first}-${WORKER_PORTS.last}`,
      sourceIps: [...ANYWHERE],
    },
    {
      description: "sproutd's own listener, which routes by hostname",
      direction: "in",
      protocol: "tcp",
      port: String(options.listenPort ?? LISTEN_PORT),
      sourceIps: [...ANYWHERE],
    },
  ];
};

/** Whether `port` is one `rules` admit from anywhere. */
export const admits = (rules: ReadonlyArray<InboundRule>, port: number): boolean =>
  rules.some((rule) => {
    if (!rule.sourceIps.includes("0.0.0.0/0")) return false;
    const [first, last] = rule.port.split("-").map((each) => Number.parseInt(each, 10));
    return port >= first! && port <= (last ?? first)!;
  });

/**
 * Why a Worker's port is outside what the Firewall opens, or `undefined`
 * when it is inside.
 */
export const portOutsideFirewall = (port: number): string | undefined =>
  port >= WORKER_PORTS.first && port <= WORKER_PORTS.last
    ? undefined
    : `port ${port} is outside ${WORKER_PORTS.first}-${WORKER_PORTS.last}, the range the pool's ` +
      `Firewall opens. Give the Worker a port in that range, or leave \`port\` out.`;
