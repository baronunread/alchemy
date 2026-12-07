/**
 * The compile kit: one tarball per sproutd release, `sproutd-kit-<version>.tar.gz`,
 * that holds everything needed to compile a Worker to a native module without a
 * sproutd checkout (plan 3, "the kit contract"). This module downloads it,
 * checks its hash and unpacks it into a cache.
 *
 * A stub: a later change implements it.
 *
 * @internal
 */
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import type { ChecksumError, KitHostUnsupported } from "./Errors.ts";
import { notImplemented } from "./Stub.ts";

/** The hosts the kit can run on. */
export type KitHost = "linux-x64" | "linux-arm64" | "macos-arm64" | "macos-x64";

/**
 * The SHA-256 of each released kit, by version, pinned in source. An unknown
 * version is an error, never a skip. Empty until the first release.
 */
export const KIT_CHECKSUMS: Readonly<Record<string, string>> = {};

/**
 * Download, verify and unpack the kit of `version` into `cacheDir`, and
 * resolve to the directory it is in. `source` overrides the release URL with
 * a URL or a local directory, for tests and unreleased builds; `checksum`
 * overrides the pinned one.
 */
export const ensureKit = (_options: {
  readonly version: string;
  readonly host: KitHost;
  readonly cacheDir: string;
  readonly source?: string | undefined;
  readonly checksum?: string | undefined;
}): Effect.Effect<string, ChecksumError | KitHostUnsupported, FileSystem.FileSystem | Path.Path> =>
  Effect.die(notImplemented("ensureKit"));
