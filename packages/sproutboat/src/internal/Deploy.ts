import { createHash } from "node:crypto";
import * as Sproutboat from "@distilled.cloud/sproutboat";
import * as Data from "effect/Data";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import type { WireBinding } from "../Metadata.ts";

/** A build ended `failed` or `canceled`. `code` is the Cloud's, for example `abi_rejected`. */
export class BuildFailed extends Data.TaggedError("SproutboatBuildFailed")<{
  readonly project: string;
  readonly buildId: string;
  readonly code: string | undefined;
  readonly message: string;
}> {}

/** The Cloud accepted the build, but no host applied the new generation. */
export class ApplyFailed extends Data.TaggedError("SproutboatApplyFailed")<{
  readonly project: string;
  readonly state: string | undefined;
  readonly message: string;
}> {}

/** A build or an apply did not finish in time. */
export class DeployTimeout extends Data.TaggedError("SproutboatDeployTimeout")<{
  readonly project: string;
  readonly message: string;
}> {}

export interface Module {
  readonly name: string;
  readonly type: "esm" | "cjs" | "text" | "sourcemap";
  readonly bytes: Uint8Array;
}

export interface BundleMetadata {
  readonly main_module: string;
  readonly compatibility_date: string;
  readonly compatibility_flags: string[];
  readonly bindings: WireBinding[];
  readonly migrations?: { new_tag: string; new_sqlite_classes: string[] };
  readonly triggers?: { crons: string[] };
}

export interface DeployInput {
  readonly project: string;
  readonly host: string;
  readonly modules: readonly Module[];
  readonly metadata: BundleMetadata;
  readonly client: { readonly name: string; readonly version?: string };
  readonly buildTimeout?: Duration.Input;
  readonly applyTimeout?: Duration.Input;
}

export interface DeployResult {
  readonly appId: string | undefined;
  readonly generation: number;
  readonly cached: boolean;
}

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

const TERMINAL_BUILD_STATES = ["ready", "failed", "canceled"];

/**
 * Wait until a host applied `generation` of the app (or a later one). A write
 * to an app, a build or a secret change, returns the generation it wrote, and
 * the change is not live before a host applied it.
 */
export const waitUntilApplied = Effect.fn(function* (input: {
  readonly project: string;
  readonly generation: number;
  readonly timeout?: Duration.Input | undefined;
}) {
  const getApp = yield* Sproutboat.getApp;
  const app = yield* getApp({ project: input.project }).pipe(
    Effect.repeat({
      schedule: Schedule.spaced("2 seconds"),
      until: (a) =>
        a.apply?.state === "failed" ||
        a.apply?.state === "fenced" ||
        (a.apply?.state === "applied" && (a.apply.applied_generation ?? 0) >= input.generation),
    }),
    Effect.timeoutOrElse({
      duration: input.timeout ?? "3 minutes",
      orElse: () =>
        Effect.fail(
          new DeployTimeout({
            project: input.project,
            message: `no host applied generation ${input.generation} of ${input.project} in time`,
          }),
        ),
    }),
  );
  if (app.apply?.state !== "applied") {
    return yield* new ApplyFailed({
      project: input.project,
      state: app.apply?.state,
      message: `apply ${app.apply?.state}: ${app.apply?.error ?? "unknown"}`,
    });
  }
  return app;
});

/**
 * Upload the modules the team does not have yet, start a `kind: "bundle"`
 * build, wait for it to finish, and wait until a host applied the generation
 * it wrote.
 *
 * `POST /v1/apps/{project}/builds` creates the app when it does not exist and
 * updates it when it does, so this one flow serves a first deploy and every
 * later one. A build of the same modules and metadata answers from the Cloud's
 * cache; the app still gets a new generation.
 */
export const deployBundle = Effect.fn(function* (input: DeployInput) {
  const findMissingSources = yield* Sproutboat.findMissingSources;
  const putSource = yield* Sproutboat.putSource;
  const createBuild = yield* Sproutboat.createBuild;
  const getBuild = yield* Sproutboat.getBuild;

  const modules = input.modules.map((module) => ({ ...module, sha256: sha256(module.bytes) }));

  // Uploads are content-addressed: only the modules the team has not sent yet.
  const { missing } = yield* findMissingSources({
    sha256: [...new Set(modules.map((m) => m.sha256))],
  });
  for (const module of modules) {
    if (missing.includes(module.sha256)) {
      yield* putSource({ sha256: module.sha256, body: module.bytes });
    }
  }

  const started = yield* createBuild({
    project: input.project,
    kind: "bundle",
    bundle: {
      main_module: input.metadata.main_module,
      modules: modules.map(({ name, type, sha256 }) => ({ name, type, sha256 })),
      metadata: { ...input.metadata },
    },
    build: { v: 1, name: input.project, client: { ...input.client } },
    spec: { hosts_patch: { add: [input.host] } },
  });

  const build = yield* getBuild({ id: started.id }).pipe(
    Effect.repeat({
      schedule: Schedule.spaced("2 seconds"),
      until: (b) => TERMINAL_BUILD_STATES.includes(b.state),
    }),
    Effect.timeoutOrElse({
      duration: input.buildTimeout ?? "15 minutes",
      orElse: () =>
        Effect.fail(
          new DeployTimeout({
            project: input.project,
            message: `build ${started.id} of ${input.project} did not finish in time`,
          }),
        ),
    }),
  );
  if (build.state !== "ready") {
    return yield* new BuildFailed({
      project: input.project,
      buildId: build.id,
      code: build.error?.code,
      message: build.error?.message ?? `build ${build.state}`,
    });
  }
  const generation = build.record_generation ?? 0;

  const app = yield* waitUntilApplied({
    project: input.project,
    generation,
    timeout: input.applyTimeout,
  });
  return { appId: app.app_id, generation, cached: started.cached === true } satisfies DeployResult;
});
