import type * as RpcServer from "alchemy/Local/RpcServer";
/**
 * The Sproutboat provider group served by the dev sidecar (see `alchemy/Local/Sidecar.ts`): the local Worker and D1 providers
 * that run on `@sproutboat/dev` instead of workerd, built per session the first time a stack asks for one of their types.
 */
import * as Layer from "effect/Layer";
import { DatabaseProviderLocal } from "./Local/D1.ts";
import { sproutboatDevServices } from "./Local/Engine.ts";
import { LocalWorkerProvider } from "./Local/Worker.ts";

export default Layer.mergeAll(LocalWorkerProvider(), DatabaseProviderLocal()).pipe(
  Layer.provide(sproutboatDevServices()),
) satisfies RpcServer.ProviderLayer;
