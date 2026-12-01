import { getCompatibility } from "@alchemy.run/cloudflare/Workers/Compatibility";
import { makeSourceContext, resolveSource } from "@alchemy.run/cloudflare/Workers/Source";
import { Worker } from "@alchemy.run/cloudflare/Workers/Worker";
import { getCronBindings } from "@alchemy.run/cloudflare/Workers/WorkerAsyncBindings";
import * as Sproutboat from "@distilled.cloud/sproutboat";
import { Unowned } from "alchemy/AdoptPolicy";
import { dotAlchemyDirectory } from "alchemy/AlchemyContext";
import { isResolved, stripEffects } from "alchemy/Diff";
import { createPhysicalName } from "alchemy/PhysicalName";
import * as Provider from "alchemy/Provider";
import type { ResourceBinding } from "alchemy/Resource";
import { Stack } from "alchemy/Stack";
import { sha256Object } from "alchemy/Util/sha256";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import {
  deployBundle,
  waitUntilApplied,
  type BundleMetadata,
  type Module,
} from "./internal/Deploy.ts";
import {
  APP_NAME_MAX_LENGTH,
  compatibilityDate,
  isValidAppName,
  moduleType,
  toAppName,
  toWireBindings,
  UnsupportedWorkerConfig,
} from "./Metadata.ts";

type WorkerProps = Worker["Props"];
type WorkerBindings = readonly ResourceBinding<Worker["Binding"]>[];

/** The domain apps are served under on Sproutboat Cloud. */
const DEFAULT_APP_DOMAIN = "sproutboat.app";

/** What Sproutboat Cloud reports as the sender of a bundle (`build.client`). */
const CLIENT = { name: "alchemy" } as const;

/**
 * Props of a `Cloudflare.Worker` that have no Sproutboat equivalent. They are
 * refused instead of being dropped silently, so a deploy never differs from
 * what the stack says.
 */
const unsupportedProps = (props: WorkerProps): string[] => {
  const unsupported: string[] = [];
  const refuse = (condition: unknown, message: string) => {
    if (condition) unsupported.push(message);
  };
  refuse(props.assets, "`assets` (static assets are not supported yet)");
  refuse(props.routes?.length, "`routes` (Cloudflare zone routes)");
  refuse(props.domain, "`domain` (custom domains are managed with `sproutboat domains`)");
  refuse(props.namespace, "`namespace` (Workers for Platforms)");
  refuse(props.version, "`version` (gradual deployments)");
  refuse(props.preview, "`preview` (Preview Workers)");
  refuse(props.tailConsumers?.length, "`tailConsumers`");
  refuse(props.streamingTailConsumers?.length, "`streamingTailConsumers`");
  refuse(props.limits, "`limits` (resource limits are fixed per plan on Sproutboat Cloud)");
  refuse(props.placement, "`placement` (Sproutboat Cloud places an app itself)");
  refuse(props.observability, "`observability`");
  refuse(props.logpush !== undefined, "`logpush`");
  refuse(props.cache, "`cache`");
  refuse(props.entrypoints && Object.keys(props.entrypoints).length > 0, "`entrypoints`");
  refuse(
    props.workersDev !== undefined,
    "`workersDev` (there is no workers.dev; an app has its own URL)",
  );
  refuse(props.access, "`access`");
  refuse(props.codeUpdateStrategy, "`codeUpdateStrategy`");
  refuse(props.source, "`source`");
  refuse(props.tags?.length, "`tags` (apps have no tags)");
  return unsupported;
};

/** Merge the env the bindings contribute (`binding.data.env`) into `props.env`. */
const withBoundEnv = (props: WorkerProps, bindings: WorkerBindings): WorkerProps => {
  const bound: Record<string, unknown> = {};
  for (const binding of bindings) {
    if ((binding as { action?: string }).action === "delete") continue;
    if (binding.data?.env) Object.assign(bound, binding.data.env);
  }
  return Object.keys(bound).length === 0 ? props : { ...props, env: { ...props.env, ...bound } };
};

const cronsOf = (props: WorkerProps, bindings: WorkerBindings): string[] =>
  Array.from(new Set([...getCronBindings(bindings), ...(props.crons ?? [])])).sort();

const secretNamesOf = (bindings: { type: string; name: string }[]) =>
  bindings
    .filter((b) => b.type === "secret_text")
    .map((b) => b.name)
    .sort();

/**
 * Everything that is uploaded with the code and decides what the app does,
 * as plain data. Its hash is what `diff` compares, so a change to a variable,
 * a binding or the compatibility date plans an update even when the bundle is
 * the same.
 */
const metadataOf = (params: {
  readonly props: WorkerProps;
  readonly bindings: WorkerBindings;
  readonly project: string;
  readonly selfUrl: string | undefined;
}) => {
  const props = withBoundEnv(params.props, params.bindings);
  const compatibility = getCompatibility(params.props);
  const wire = toWireBindings({
    bindings: params.bindings.flatMap((b) => b.data?.bindings ?? []),
    env: props.env,
    project: params.project,
    selfUrl: params.selfUrl,
  });
  return {
    compatibility: { date: compatibilityDate(compatibility.date), flags: compatibility.flags },
    bindings: wire.bindings,
    unsupported: wire.unsupported,
    durableObjectClasses: wire.durableObjectClasses,
    crons: cronsOf(params.props, params.bindings),
  };
};

const emptyHash = {
  assets: undefined,
  bundle: undefined,
  input: undefined,
  additionalWorkspaces: undefined,
};

const unwrap = (value: unknown): unknown =>
  Redacted.isRedacted(value) ? Redacted.value(value) : value;

const validateName = (name: string) =>
  isValidAppName(name)
    ? Effect.succeed(name)
    : Effect.fail(
        new UnsupportedWorkerConfig({
          message: `"${name}" is not a Sproutboat app name: use 3 to ${APP_NAME_MAX_LENGTH} lowercase letters, digits and dashes, not starting or ending with a dash.`,
        }),
      );

/** The app name: the Worker's `name`, or one generated from the stack, stage and logical id. */
const resolveName = (id: string, name: string | undefined) =>
  (name !== undefined
    ? Effect.succeed(name)
    : createPhysicalName({ id, maxLength: APP_NAME_MAX_LENGTH, lowercase: true }).pipe(
        Effect.map(toAppName),
      )
  ).pipe(Effect.flatMap(validateName));

/**
 * The Sproutboat provider for `Cloudflare.Worker`.
 *
 * Alchemy builds the Worker with the same source builder the Cloudflare
 * provider runs (Rolldown for `main`, the framework sources, `bundle: false`),
 * so a Worker deploys to Sproutboat Cloud with the code and bindings it has
 * for Cloudflare. The build output is uploaded as it is, as the modules of a
 * `kind: "bundle"` build together with the metadata of a Cloudflare script
 * upload; there is no CLI step.
 */
export const LiveWorkerProvider = () =>
  Provider.effect(
    Worker,
    Effect.gen(function* () {
      const stack = yield* Stack;
      const dotAlchemy = yield* dotAlchemyDirectory;
      const getWhoami = yield* Sproutboat.getWhoami;
      const getApp = yield* Sproutboat.getApp;
      const deleteApp = yield* Sproutboat.deleteApp;
      const patchSecrets = yield* Sproutboat.patchSecrets;
      // The domain the Cloud serves apps under. The Cloud does not report it, so
      // another Sproutboat Cloud sets `SPROUTBOAT_APP_DOMAIN`; an app that exists
      // already tells its own host through its routes.
      const appDomain = yield* Config.String("SPROUTBOAT_APP_DOMAIN").pipe(
        Config.withDefault(DEFAULT_APP_DOMAIN),
        Effect.orDie,
      );
      const hostOf = (
        app: { routes?: readonly { kind?: string; host?: string }[] | undefined } | undefined,
        project: string,
        slug: string,
      ) =>
        app?.routes?.find((route) => route.kind === "platform" && route.host)?.host ??
        `${project}.${slug}.${appDomain}`;

      const sourceContext = (id: string, fqn: string, workerName: string, props: WorkerProps) =>
        makeSourceContext({
          dotAlchemy,
          id,
          fqn,
          workerName,
          props,
          compatibility: getCompatibility(props),
          stack: { name: stack.name, stage: stack.stage },
        });

      const team = Effect.fn(function* () {
        const whoami = yield* getWhoami({});
        if (!whoami.organization_slug) {
          return yield* new UnsupportedWorkerConfig({
            message:
              "The Sproutboat API key belongs to a team without a slug, so apps have no host name.",
          });
        }
        return { id: whoami.organization, slug: whoami.organization_slug };
      });

      const observe = (project: string) =>
        getApp({ project }).pipe(
          Effect.map((app) => app as typeof app | undefined),
          Effect.catchTag("NotFound", () => Effect.succeed(undefined)),
        );

      const attributes = (params: {
        project: string;
        appId: string | undefined;
        team: { id: string; slug: string };
        host: string;
        hash: NonNullable<Worker["Attributes"]["hash"]>;
        durableObjectClasses: string[];
        crons: string[];
        secretNames: string[];
      }): Worker["Attributes"] => {
        const url = `https://${params.host}`;
        return {
          workerId: params.appId ?? params.project,
          workerName: params.project,
          namespace: undefined,
          logpush: undefined,
          url,
          urls: [url],
          domain: undefined,
          tags: undefined,
          durableObjectNamespaces: Object.fromEntries(
            params.durableObjectClasses.map((className) => [className, className]),
          ),
          accountId: params.team.id,
          routes: [],
          crons: params.crons,
          secretNames: params.secretNames,
          hash: params.hash,
        };
      };

      return {
        stables: ["workerId", "workerName", "accountId", "url", "urls"],
        // An app has no ownership marker, so account-wide enumeration would
        // let `alchemy unsafe nuke` delete apps this stack never created.
        nuke: { skip: true },
        list: () => Effect.succeed([]),

        lookup: Effect.fn(function* ({ name }) {
          const app = yield* observe(name);
          if (app === undefined) return undefined;
          const owner = yield* team();
          return attributes({
            project: name,
            appId: app.app_id,
            team: owner,
            host: hostOf(app, name, owner.slug),
            hash: emptyHash,
            durableObjectClasses: [],
            crons: app.spec?.crons ?? [],
            secretNames: [],
          });
        }),

        read: Effect.fn(function* ({ id, olds, output }) {
          const project = output?.workerName ?? (yield* resolveName(id, olds?.name));
          const app = yield* observe(project);
          if (app === undefined) return undefined;
          if (output !== undefined) return { ...output, workerId: app.app_id ?? output.workerId };
          // The app exists but this stack has no record of deploying it, and an
          // app carries no ownership marker: leave the takeover to `--adopt`.
          const owner = yield* team();
          return Unowned(
            attributes({
              project,
              appId: app.app_id,
              team: owner,
              host: hostOf(app, project, owner.slug),
              hash: emptyHash,
              durableObjectClasses: [],
              crons: app.spec?.crons ?? [],
              secretNames: [],
            }),
          );
        }),

        diff: Effect.fn(function* ({ id, fqn, news: desired, olds, output, newBindings }) {
          const news = stripEffects(desired);
          if (!isResolved(news)) return undefined;
          const project = output?.workerName ?? (yield* resolveName(id, olds?.name));
          const nextName = news.name ?? project;
          if (nextName !== project) return { action: "replace" } as const;
          if (output === undefined) return undefined;
          // Settings Sproutboat has no equivalent for must reach `reconcile`, which
          // refuses them; a noop here would let them slip in on a deployed Worker.
          if (unsupportedProps(news).length > 0) return { action: "update" } as const;
          // A key of another team would create the app there and orphan this one.
          if (output.accountId !== (yield* team()).id) return { action: "replace" } as const;
          if (!Array.isArray(newBindings) || !isResolved(newBindings)) return undefined;

          const source = yield* resolveSource(news);
          const slots = yield* source.hash(sourceContext(id, fqn, project, news), output.hash);
          if (slots.bundle !== undefined && slots.bundle !== output.hash?.bundle) {
            return { action: "update" } as const;
          }
          const metadata = yield* sha256Object(
            JSON.parse(
              JSON.stringify(
                metadataOf({
                  props: news,
                  bindings: newBindings as WorkerBindings,
                  project,
                  selfUrl: undefined,
                }),
                (_key, value) => unwrap(value),
              ),
            ),
          );
          return output.hash?.metadata === metadata
            ? ({ action: "noop" } as const)
            : ({ action: "update" } as const);
        }),

        reconcile: Effect.fn(function* ({ id, fqn, news, output, bindings, session }) {
          // Observe: who owns the key, and what the app is called.
          const project = output?.workerName ?? (yield* resolveName(id, news.name));
          const owner = yield* team();
          const existing = yield* observe(project);
          const host = hostOf(existing, project, owner.slug);
          const selfUrl = `https://${host}`;

          const refused = unsupportedProps(news);
          const metadata = metadataOf({ props: news, bindings, project, selfUrl });
          refused.push(...metadata.unsupported);
          if (refused.length > 0) {
            return yield* new UnsupportedWorkerConfig({
              message: `Worker "${id}" cannot be deployed to Sproutboat Cloud: ${refused.join("; ")}`,
            });
          }

          // Build with the Cloudflare provider's own source builder.
          yield* session.note(`Building ${project}`, { kind: "status" });
          const source = yield* resolveSource(news);
          const built = yield* source.build(sourceContext(id, fqn, project, news));
          if (built.assets !== undefined) {
            return yield* new UnsupportedWorkerConfig({
              message: `Worker "${id}" builds static assets, which Sproutboat Cloud does not take through a bundle build yet.`,
            });
          }
          if (built.bundle === undefined) {
            return yield* new UnsupportedWorkerConfig({
              message: `Worker "${id}" has no code to deploy (an assets-only Worker is not supported).`,
            });
          }

          const modules: Module[] = [];
          const encoder = yield* Effect.sync(() => new TextEncoder());
          for (const file of built.bundle.files) {
            const type = moduleType(file);
            if (type === undefined) {
              return yield* new UnsupportedWorkerConfig({
                message: `Worker "${id}" module ${file.path} is a data or WebAssembly module; Sproutboat Cloud takes JavaScript and text modules only.`,
              });
            }
            // Source maps are large and nothing on the Cloud reads them yet.
            if (type === "sourcemap") continue;
            modules.push({
              name: file.path,
              type,
              bytes: typeof file.content === "string" ? encoder.encode(file.content) : file.content,
            });
          }

          const wireMetadata: BundleMetadata = {
            main_module: built.bundle.files[0].path,
            compatibility_date: metadata.compatibility.date,
            compatibility_flags: metadata.compatibility.flags,
            bindings: [
              ...metadata.bindings,
              { type: "plain_text", name: "ALCHEMY_PHASE", text: "runtime" },
              { type: "plain_text", name: "ALCHEMY_WORKER_NAME", text: project },
              { type: "plain_text", name: "ALCHEMY_STACK_NAME", text: stack.name },
              { type: "plain_text", name: "ALCHEMY_STAGE", text: stack.stage },
            ],
            ...(metadata.durableObjectClasses.length > 0
              ? {
                  migrations: {
                    new_tag: "alchemy:v1",
                    new_sqlite_classes: metadata.durableObjectClasses,
                  },
                }
              : {}),
            ...(metadata.crons.length > 0 ? { triggers: { crons: metadata.crons } } : {}),
          };

          // A secret that left `env` leaves the app too. Only the names this
          // stack set before are touched, never a secret set some other way.
          // This runs BEFORE the build: the Cloud snapshots an app's secrets
          // when a build is activated, so a delete through the secrets API alone
          // leaves the running module with the old value (verified live on
          // 2026-12-01: the API listed no secret and the app still answered with
          // it until the next build). The build that follows picks up the
          // smaller set.
          const secretNames = secretNamesOf(metadata.bindings);
          const removed = (output?.secretNames ?? []).filter((name) => !secretNames.includes(name));
          if (removed.length > 0) {
            const patched = yield* patchSecrets({ project, delete: removed }).pipe(
              Effect.map((patch) => patch.record_generation),
              Effect.catchTag("NotFound", () => Effect.succeed(undefined)),
            );
            if (patched !== undefined) yield* waitUntilApplied({ project, generation: patched });
          }

          // Ensure + sync: one build creates the app or updates it in place.
          yield* session.note(`Deploying ${project} (${modules.length} modules)`, {
            kind: "status",
          });
          const deployed = yield* deployBundle({
            project,
            host,
            modules,
            metadata: wireMetadata,
            client: CLIENT,
          });

          const metadataHash = yield* sha256Object(
            JSON.parse(
              JSON.stringify(
                metadataOf({ props: news, bindings, project, selfUrl: undefined }),
                (_key, value) => unwrap(value),
              ),
            ),
          );
          const liveHost = hostOf(deployed.app, project, owner.slug);
          yield* session.note(
            `${project} is live at https://${liveHost} (generation ${deployed.generation})`,
            {
              kind: "status",
            },
          );
          return attributes({
            project,
            appId: deployed.appId,
            team: owner,
            host: liveHost,
            hash: {
              assets: undefined,
              bundle: built.bundle.hash,
              input: undefined,
              additionalWorkspaces: undefined,
              metadata: metadataHash,
            },
            durableObjectClasses: metadata.durableObjectClasses,
            crons: metadata.crons,
            secretNames,
          });
        }),

        delete: Effect.fn(function* ({ output }) {
          yield* deleteApp({ project: output.workerName }).pipe(
            Effect.catchTag("NotFound", () => Effect.void),
          );
          // Wait until the app is gone: a replacement or a redeploy of the same
          // name right after would otherwise meet the old app.
          yield* observe(output.workerName).pipe(
            Effect.repeat({
              schedule: Schedule.spaced("1 second"),
              until: (app) => app === undefined,
              times: 30,
            }),
          );
        }),
      };
    }),
  );
