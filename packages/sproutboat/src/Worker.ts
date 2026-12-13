import { getCompatibility } from "@alchemy.run/cloudflare/Workers/Compatibility";
import { makeSourceContext, resolveSource } from "@alchemy.run/cloudflare/Workers/Source";
import { Worker } from "@alchemy.run/cloudflare/Workers/Worker";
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
import { DeleteTimeout, UnsupportedWorkerConfig, WrongTeam } from "./Errors.ts";
import {
  deployBundle,
  waitUntilApplied,
  type BundleMetadata,
  type Module,
} from "./internal/Deploy.ts";
import { bundleMetadataOf, metadataOf, secretNamesOf } from "./internal/WorkerMetadata.ts";
import {
  APP_NAME_MAX_LENGTH,
  compatibilityDateOf,
  isValidAppName,
  MIN_COMPATIBILITY_DATE,
  moduleType,
  toAppName,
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
export const unsupportedProps = (props: WorkerProps): string[] => {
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
  // An Effect Worker that lists `WorkerEntrypoint` classes (`entrypoints: [Gateway]`) exports them under `props.exports`.
  // sproutd serves a Worker's default export only, so a named entrypoint would be dropped silently.
  const namedEntrypoints = Object.entries(props.exports ?? {})
    .filter(([, value]) => (value as { kind?: string }).kind === "entrypoint")
    .map(([name]) => name);
  refuse(
    namedEntrypoints.length > 0,
    `named entrypoints (${namedEntrypoints.join(", ")}): Sproutboat Cloud serves a Worker's default export only`,
  );
  refuse(props.prewarm, "`prewarm` (Construction runs on the first request on Sproutboat Cloud)");
  refuse(
    props.workersDev !== undefined,
    "`workersDev` (there is no workers.dev; an app has its own URL)",
  );
  refuse(props.access, "`access`");
  refuse(props.codeUpdateStrategy, "`codeUpdateStrategy`");
  refuse(props.tags?.length, "`tags` (apps have no tags)");
  return unsupported;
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
      const listSecrets = yield* Sproutboat.listSecrets;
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

      /**
       * The team the key belongs to, and the pin `SPROUTBOAT_TEAM` places on it:
       * with the variable set, every operation that reads, writes or deletes an
       * app refuses to run against any other team.
       */
      const pinnedTeam = yield* Config.option(Config.String("SPROUTBOAT_TEAM")).pipe(Effect.orDie);
      const team = Effect.fn(function* (project?: string) {
        const whoami = yield* getWhoami({});
        if (!whoami.organization_slug) {
          return yield* new UnsupportedWorkerConfig({
            message:
              "The Sproutboat API key belongs to a team without a slug, so apps have no host name.",
          });
        }
        const actual = whoami.organization_slug;
        if (pinnedTeam._tag === "Some" && pinnedTeam.value !== actual) {
          return yield* new WrongTeam({
            project,
            expected: pinnedTeam.value,
            actual,
            message: `SPROUTBOAT_TEAM is '${pinnedTeam.value}', but the API key belongs to team '${actual}'. Refusing to touch team '${actual}'.`,
          });
        }
        return { id: whoami.organization, slug: actual };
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
          const crons = app.spec?.crons ?? [];
          if (output !== undefined) {
            // Observation over assumption: a Worker's crons can change without
            // this stack (a CLI deploy). Secrets are narrowed to the names the
            // stack itself set: `drift --repair` reconciles from these
            // attributes, and reporting every listed secret would make it
            // delete one set with the CLI or the dashboard. A stack secret
            // deleted out of band disappears from the list, so drift still
            // reports it and repair re-adds it. `secret:list` is not in every
            // key's grants, and a key without it still owns the app, so keep
            // what state recorded.
            const secretNames = yield* listSecrets({ project }).pipe(
              Effect.map((listed) =>
                (output.secretNames ?? []).filter((name) => (listed.secrets ?? []).includes(name)),
              ),
              Effect.catchTags({
                Forbidden: () => Effect.succeed(output.secretNames ?? []),
                NotFound: () => Effect.succeed(output.secretNames ?? []),
              }),
            );
            return {
              ...output,
              workerId: app.app_id ?? output.workerId,
              crons,
              secretNames,
            };
          }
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
              crons,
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
          if (!Array.isArray(newBindings) || !isResolved(newBindings)) return undefined;

          const source = yield* resolveSource(
            // `stripEffects` keeps plain data only, so it drops the hook
            // functions of `build` plugins. Hashing builds the bundle, which
            // needs them as written.
            (desired as WorkerProps).build === undefined
              ? news
              : { ...news, build: (desired as WorkerProps).build },
          );
          const slots = yield* source.hash(sourceContext(id, fqn, project, news), output.hash);
          // Compare every slot the source owns, as Cloudflare's provider does:
          // a source whose code lives in `input` (vite-style sources) would
          // otherwise plan a noop for a code change.
          const changed = (["bundle", "input", "assets"] as const).some((slot) => {
            const next = slots[slot];
            return next !== undefined && next !== output.hash?.[slot];
          });
          if (changed) return { action: "update" } as const;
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
          if (output !== undefined && output.accountId !== owner.id) {
            // The key belongs to another team than the one this Worker was
            // deployed with. A replacement cannot move the app (the old
            // generation's delete would run with the new key and target the
            // new team's app of the same name), so the old app stays where it
            // is and the deploy continues on the new team.
            yield* Effect.logWarning(
              `Worker "${id}" was deployed to team ${output.accountId}, and this key belongs to team ${owner.id} (${owner.slug}). It now deploys to ${owner.slug}; the app on team ${output.accountId} is not deleted.`,
            );
          }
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

          // The Cloud refuses a bundle built for a date before
          // MIN_COMPATIBILITY_DATE. Raising it changes what the Worker runs
          // under, so say so instead of doing it silently.
          const compatibility = compatibilityDateOf(getCompatibility(news).date);
          // Alchemy chooses its own default date; raising that is the provider
          // matching the Cloud, not overriding what the stack asked for. A date
          // the Worker declares is raised with a warning.
          if (compatibility.raisedFrom !== undefined && news.compatibility?.date !== undefined) {
            yield* Effect.logWarning(
              `Worker "${id}" sets compatibility date ${compatibility.raisedFrom}, which Sproutboat Cloud refuses; it deploys as ${compatibility.date} instead. Set a date of ${MIN_COMPATIBILITY_DATE} or later to remove this warning.`,
            );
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

          const wireMetadata: BundleMetadata = bundleMetadataOf({
            metadata,
            mainModule: built.bundle.files[0].path,
            project,
            stack,
          });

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
            if (patched !== undefined) {
              // The delete is a write of its own and restarts the app; the
              // build below writes the authoritative generation. A slow or
              // failed apply of this intermediate generation is not a deploy
              // failure, so it is reported and the build goes on.
              yield* waitUntilApplied({
                project,
                generation: patched,
                timeout: "45 seconds",
              }).pipe(
                Effect.catchTags({
                  SproutboatApplyFailed: (error) => Effect.logWarning(error.message),
                  SproutboatDeployTimeout: (error) => Effect.logWarning(error.message),
                }),
              );
            }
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
              assets: built.hash.assets,
              bundle: built.hash.bundle ?? built.bundle.hash,
              input: built.hash.input,
              additionalWorkspaces: built.hash.additionalWorkspaces,
              metadata: metadataHash,
            },
            durableObjectClasses: metadata.durableObjectClasses,
            crons: metadata.crons,
            secretNames,
          });
        }),

        delete: Effect.fn(function* ({ output }) {
          // The app belongs to the team it was deployed with. A key of another
          // team (a swapped CI secret, a mix-up between profiles) would delete
          // that team's app of the same name, which this stack never created,
          // and leave the real one. `team()` also enforces `SPROUTBOAT_TEAM`.
          const owner = yield* team(output.workerName);
          if (output.accountId !== undefined && output.accountId !== owner.id) {
            return yield* new WrongTeam({
              project: output.workerName,
              expected: output.accountId,
              actual: owner.id,
              message: `Worker "${output.workerName}" was deployed to team ${output.accountId}, but the API key belongs to team ${owner.id} (${owner.slug}). Refusing to delete the app of that name on '${owner.slug}'; run the destroy with the key of the team that deployed it.`,
            });
          }
          yield* deleteApp({ project: output.workerName }).pipe(
            Effect.catchTag("NotFound", () => Effect.void),
          );
          // Wait until the app is gone: a replacement or a redeploy of the same
          // name right after would otherwise meet the old app. Reporting success
          // while it still exists is worse than failing here.
          const remaining = yield* observe(output.workerName).pipe(
            Effect.repeat({
              schedule: Schedule.spaced("1 second"),
              until: (app) => app === undefined,
              times: 30,
            }),
          );
          if (remaining !== undefined) {
            return yield* new DeleteTimeout({
              project: output.workerName,
              message: `app "${output.workerName}" still exists 30 seconds after its delete; a replacement or a redeploy of the same name would meet it`,
            });
          }
        }),
      };
    }),
  );
