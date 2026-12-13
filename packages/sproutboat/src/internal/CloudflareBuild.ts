/**
 * Where the provider borrows Cloudflare's source builder. A Sproutboat Worker is bundled by the same Rolldown pipeline and
 * entry as a Cloudflare one; that pipeline is typed over Cloudflare's `WorkerProps`, which {@link WorkerProps} is a subset of.
 * The casts live here so no other module needs one.
 *
 * @internal
 */
import { getCompatibility } from "@alchemy.run/cloudflare/Workers/Compatibility";
import { makeSourceContext, resolveSource } from "@alchemy.run/cloudflare/Workers/Source";
import type { WorkerProps as CloudflareWorkerProps } from "@alchemy.run/cloudflare/Workers/Worker";
import type { WorkerProps } from "../Worker.ts";

export const asBuildProps = (props: WorkerProps) => props as unknown as CloudflareWorkerProps;

export const compatibilityOf = (props: WorkerProps) => getCompatibility(asBuildProps(props));

export const sourceOf = (props: WorkerProps) => resolveSource(asBuildProps(props));

export const sourceContextOf = (params: {
  dotAlchemy: string | undefined;
  id: string;
  fqn: string;
  workerName: string;
  props: WorkerProps;
  stack: { name: string; stage: string };
}) =>
  makeSourceContext({
    dotAlchemy: params.dotAlchemy,
    id: params.id,
    fqn: params.fqn,
    workerName: params.workerName,
    props: asBuildProps(params.props),
    compatibility: compatibilityOf(params.props),
    stack: params.stack,
  });
