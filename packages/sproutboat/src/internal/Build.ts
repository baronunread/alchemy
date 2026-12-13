/**
 * What a Worker is built from: its compatibility settings, and the options of the bundler. The date and flags are what
 * `Cloudflare.Worker` computes for the same props (`nodejs_compat` by default, and the flags the Effect bridge needs), so a
 * Worker runs under the same settings on both.
 *
 * @internal
 */
import {
  getCompatibility,
  getToolingCompatibility,
} from "@alchemy.run/cloudflare/Workers/Compatibility";
import type { WorkerProps as CloudflareWorkerProps } from "@alchemy.run/cloudflare/Workers/Worker";
import type { WorkerProps } from "../Worker.ts";
import type { BuildInput } from "./Bundle.ts";

const asCloudflareProps = (props: WorkerProps) => props as unknown as CloudflareWorkerProps;

export const compatibilityOf = (props: WorkerProps) => getCompatibility(asCloudflareProps(props));

export const buildInputOf = (params: {
  id: string;
  props: WorkerProps;
  stack: { name: string; stage: string };
}): BuildInput => {
  const { props } = params;
  if (props.main === undefined || props.main === "") {
    throw new Error(
      `Worker "${params.id}" has no \`main\`: Sproutboat Cloud runs code, and an assets-only Worker is not supported.`,
    );
  }
  return {
    id: params.id,
    main: props.main,
    compatibility: getToolingCompatibility(compatibilityOf(props), props.main),
    entry: props.isExternal
      ? { kind: "external" }
      : { kind: "effect", exports: props.exports ?? {} },
    stack: { name: params.stack.name, stage: params.stack.stage },
    extraOptions: props.build,
    rules: props.rules,
  };
};
