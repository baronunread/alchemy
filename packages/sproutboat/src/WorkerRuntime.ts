export const WorkerTypeId = "Sproutboat.Worker";
export type WorkerTypeId = typeof WorkerTypeId;

export { WorkerEnvironment } from "alchemy/Workers/WorkerEnvironment";
export { EventLifetime, makeEventLifetime, runInBackground } from "alchemy/Workers/EventLifetime";
export {
  ExportedHandlerMethods,
  isWorkerEvent,
  type WorkerEvent,
} from "alchemy/Workers/Workerd/WorkerEvent";
// The bundle runs behind the Workers runtime bridge, which hands every event the execution context of a Workers runtime.
// `ctx.cache` and `ctx.access` are Cloudflare services that Sproutboat has no equivalent for.
export {
  WorkerExecutionContext,
  fromExecutionContext,
  waitUntil,
  type WorkerExecutionContextService,
} from "@alchemy.run/cloudflare/Workers/WorkerRuntime";
