/**
 * What a Worker is built from: its compatibility settings, and the options of the bundler.
 *
 * The date and flags follow the rules `Cloudflare.Worker` applies (`nodejs_compat` by default, the module registry flags, and the
 * two flags the Effect bridge cannot run without), computed from the same runtime constants, so a Worker runs under the same
 * settings on both. They are computed here rather than imported from the Cloudflare provider, which this package does not
 * depend on.
 *
 * @internal
 */
import {
  DEFAULT_COMPATIBILITY_DATE,
  NODEJS_COMPAT_DEFAULT_ON,
  withDefaultFlags,
} from "@alchemy.run/cloudflare-runtime/core/internal/constants";
import * as Effect from "effect/Effect";
import { UnsupportedWorkerConfig } from "../Errors.ts";
import { compatibilityDate } from "../Metadata.ts";
import type { WorkerProps } from "../Worker.ts";
import type { BuildInput } from "./Bundle.ts";

/**
 * The Effect bridge builds its layer stack once per isolate and shares the in-flight build across concurrent events, which is
 * only sound with the corrected cross-request promise semantics. Disabling them is refused, as is disabling `ctx.exports`,
 * which a Worker that binds itself calls through.
 */
const CROSS_REQUEST_PROMISE_RESOLUTION = "handle_cross_request_promise_resolution";
const DISABLE_CTX_EXPORTS = "disable_ctx_exports";

/** The date and flags a Worker asked for, or the defaults: what `Cloudflare.Worker` would run under for the same props. */
export const compatibilityOf = (props: WorkerProps) => {
  const date = props.compatibility?.date ?? DEFAULT_COMPATIBILITY_DATE;
  return {
    date,
    flags: withDefaultFlags(props.compatibility?.flags, {
      date,
      python: false,
      isExternal: props.isExternal ?? false,
      bundle: undefined,
    }),
  };
};

/** Flags the Worker may not set. */
const refusedFlags = (props: WorkerProps): string[] => {
  const flags = props.compatibility?.flags ?? [];
  const refused: string[] = [];
  if (!props.isExternal && flags.includes(`no_${CROSS_REQUEST_PROMISE_RESOLUTION}`)) {
    refused.push(
      `the "no_${CROSS_REQUEST_PROMISE_RESOLUTION}" compatibility flag (the Effect runtime shares its layer build across concurrent requests)`,
    );
  }
  if (!props.isExternal && flags.includes(DISABLE_CTX_EXPORTS)) {
    refused.push(
      `the "${DISABLE_CTX_EXPORTS}" compatibility flag (the Effect runtime calls a Worker's own entrypoints through \`ctx.exports\`)`,
    );
  }
  return refused;
};

/**
 * What the bundler is given. The date is the one the upload will carry (raised to the Cloud's minimum), so the build and the
 * upload agree.
 *
 * A Worker written without Effect is built unminified unless it says otherwise: the dev engine and the Cloud wrap a module in
 * code of their own, and a minified module that imports `cloudflare:workers` leaves that import where a wrapper cannot hold
 * it (see the engine note next to this default).
 */
export const buildInputOf = (params: {
  id: string;
  props: WorkerProps;
  stack: { name: string; stage: string };
}) =>
  Effect.gen(function* () {
    const { props } = params;
    if (props.main === undefined || props.main === "") {
      return yield* new UnsupportedWorkerConfig({
        message: `Worker "${params.id}" has no \`main\`: Sproutboat Cloud runs code, and an assets-only Worker is not supported.`,
      });
    }
    const refused = refusedFlags(props);
    if (refused.length > 0) {
      return yield* new UnsupportedWorkerConfig({
        message: `Worker "${params.id}" cannot be built: ${refused.join("; ")}.`,
      });
    }
    const compatibility = compatibilityOf(props);
    const tooling = {
      date: compatibilityDate(compatibility.date),
      // Tooling reads Node support from the explicit flag only, so it is materialized once the date makes it a default.
      flags:
        compatibility.date < NODEJS_COMPAT_DEFAULT_ON ||
        compatibility.flags.some((flag) => /^(no_)?nodejs_compat(_v2)?$/.test(flag))
          ? compatibility.flags
          : [...compatibility.flags, "nodejs_compat"],
    };
    const extraOptions = props.isExternal
      ? { ...props.build, output: { minify: false, ...props.build?.output } }
      : props.build;
    return {
      id: params.id,
      main: props.main,
      compatibility: tooling,
      entry: props.isExternal
        ? ({ kind: "external" } as const)
        : ({ kind: "effect", exports: props.exports ?? {} } as const),
      stack: { name: params.stack.name, stage: params.stack.stage },
      extraOptions,
      rules: props.rules,
    } satisfies BuildInput;
  });
