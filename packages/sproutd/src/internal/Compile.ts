/**
 * Compile one Worker's bundle to `module.so` with the kit, on the deploy
 * machine or, with `compile: "box"`, on the server, behind a cache keyed by
 * the bundle, the wrangler file and the kit's manifest.
 *
 * A stub: a later change implements it.
 *
 * @internal
 */
import type { SshClient } from "@alchemy.run/hetzner";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import type { CompileFailed, CompileRefused } from "./Errors.ts";
import { notImplemented } from "./Stub.ts";

/** One compiled app: a directory holding `module.so`, `wrangler.jsonc` and `build.json`. */
export interface CompiledApp {
  /** The directory the three files are in. */
  readonly dir: string;
  /** The compile was answered from the cache. */
  readonly cached: boolean;
}

/**
 * Compile the Worker `name` on this machine: `<kitDir>/compile --wrangler <file> --out <dir>`.
 * Exit 2 is a refusal with reasons, any other non-zero exit is a crash.
 */
export const compileWorker = (_options: {
  readonly name: string;
  readonly kitDir: string;
  readonly wranglerPath: string;
  readonly outDir: string;
  readonly cacheDir: string;
}): Effect.Effect<CompiledApp, CompileRefused | CompileFailed, FileSystem.FileSystem | Path.Path> =>
  Effect.die(notImplemented("compileWorker"));

/**
 * The same compile on the server, through `ssh` (`compile: "box"`): upload the
 * inputs, run the kit there, download the three files.
 */
export const compileOnBox = (_options: {
  readonly name: string;
  readonly ssh: SshClient;
  readonly wranglerPath: string;
  readonly outDir: string;
}): Effect.Effect<CompiledApp, CompileRefused | CompileFailed, FileSystem.FileSystem | Path.Path> =>
  Effect.die(notImplemented("compileOnBox"));
