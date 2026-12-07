import * as SproutdHetzner from "@alchemy.run/sproutd/Hetzner";

/**
 * The pool every Worker of the fixture runs on: one Hetzner Cloud Server the
 * pool creates, with its Firewall and deploy key. The suite describes the
 * release and the kit through the environment, as `fixtures/pool/box.ts` does.
 */
const optional = (source: string | undefined, checksum: string | undefined) =>
  source === undefined ? {} : { source, ...(checksum === undefined ? {} : { checksum }) };

export const Box = SproutdHetzner.Server("Box", {
  serverType: process.env.SPROUTD_HETZNER_TYPE ?? "cx23",
  location: process.env.SPROUTD_HETZNER_LOCATION ?? "nbg1",
  // Every resource the pool creates carries it, so the suite can check none is left.
  labels: { purpose: "sproutd-pool-test" },
  ...(process.env.SPROUTD_HETZNER_SSH_FROM === undefined
    ? {}
    : { firewall: { sshFrom: [process.env.SPROUTD_HETZNER_SSH_FROM] } }),
  version: process.env.SPROUTD_POOL_VERSION ?? "2026.12.22",
  release: optional(process.env.SPROUTD_POOL_RELEASE, process.env.SPROUTD_POOL_RELEASE_SHA256),
  kit: optional(process.env.SPROUTD_POOL_KIT, process.env.SPROUTD_POOL_KIT_SHA256),
  reapMs: 5_000,
  retainData: false,
});
