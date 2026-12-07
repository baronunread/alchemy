import type * as Docker from "@alchemy.run/docker";
import { PoolHost } from "@alchemy.run/workerd";
import type { Stack } from "alchemy/Stack";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { SproutdPoolSettings } from "../internal/PoolHost.ts";
import { notImplemented } from "../internal/Stub.ts";
import type { Providers } from "../Providers.ts";

/** What `SproutdDocker.Container` takes beside the settings every sproutd pool has. */
export interface ContainerOptions extends SproutdPoolSettings {
  /**
   * Run on a Docker engine that is not amd64, under emulation. sproutd under
   * amd64 emulation is untested.
   * @default false
   */
  allowEmulation?: boolean;
}

/**
 * Run a sproutd pool in one local Docker container: the image is the sproutd
 * release with the compiled apps baked in, rebuilt on every deploy, and the
 * apps' data lives in a named volume. Every Worker's port is published on
 * localhost. It is for trying a stack with no server: a redeploy restarts the
 * container, so there is no hot deploy. sproutd's open mode runs code you
 * trust and is not a sandbox.
 *
 * ### Running Workers locally
 * **Example:** One container on the local Docker engine
 * ```typescript
 * export const Default = SproutdDocker.Container("Default");
 * ```
 *
 * @layer
 * @provides Workerd.PoolHost
 * @product Docker
 */
export const Container = (
  id: string,
  _options: ContainerOptions = {},
): Layer.Layer<PoolHost, never, Stack | Providers | Docker.Providers> =>
  Layer.effect(PoolHost, Effect.die(notImplemented(`SproutdDocker.Container '${id}'`)));
