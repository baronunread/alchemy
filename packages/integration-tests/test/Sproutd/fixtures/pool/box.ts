import { readFileSync } from "node:fs";
import * as SproutdSsh from "@alchemy.run/sproutd/Ssh";
import * as Redacted from "effect/Redacted";

/**
 * The pool every Worker of the fixture runs on: a box reached over SSH.
 * The suite points it at the box it runs on (a boat VM); without that it
 * names a box that is never reached, which is all a plan needs.
 */
const keyPath = process.env.SPROUTD_POOL_KEY;
const optional = (source: string | undefined, checksum: string | undefined) =>
  source === undefined ? {} : { source, ...(checksum === undefined ? {} : { checksum }) };

export const Box = SproutdSsh.Host("Box", {
  host: process.env.SPROUTD_POOL_HOST ?? "203.0.113.10",
  user: process.env.SPROUTD_POOL_USER ?? "root",
  // A pinned host key, to check the pool refuses a box that presents another one.
  ...(process.env.SPROUTD_POOL_HOSTKEY === undefined
    ? {}
    : { hostKey: process.env.SPROUTD_POOL_HOSTKEY }),
  privateKey: Redacted.make(keyPath === undefined ? "unused" : readFileSync(keyPath, "utf8")),
  version: process.env.SPROUTD_POOL_VERSION ?? "2026.12.22",
  release: {
    ...optional(process.env.SPROUTD_POOL_RELEASE, process.env.SPROUTD_POOL_RELEASE_SHA256),
    ...(process.env.SPROUTD_POOL_RELEASE === undefined &&
    process.env.SPROUTD_POOL_RELEASE_SHA256 !== undefined
      ? { checksum: process.env.SPROUTD_POOL_RELEASE_SHA256 }
      : {}),
  },
  kit: optional(process.env.SPROUTD_POOL_KIT, process.env.SPROUTD_POOL_KIT_SHA256),
  reapMs: 5_000,
  // The suite destroys its stack: take the apps' data with it, so a run on the same box starts clean.
  retainData: false,
  ...(process.env.SPROUTD_POOL_COMPILE === "box" ? { compile: "box" as const } : {}),
});
