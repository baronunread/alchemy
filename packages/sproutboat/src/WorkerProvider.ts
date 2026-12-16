import * as Sproutboat from "@distilled.cloud/sproutboat";
import { Unowned } from "alchemy/AdoptPolicy";
import { isResolved, stripEffects } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import type { ResourceBinding } from "alchemy/Resource";
import { Stack } from "alchemy/Stack";
import { sha256Object } from "alchemy/Util/sha256";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import { DeleteTimeout, NotRecordedApp, UnsupportedWorkerConfig, WrongTeam } from "./Errors.ts";
import { resolveName } from "./internal/AppName.ts";
import { buildInputOf, compatibilityOf } from "./internal/Build.ts";
import { buildBundle } from "./internal/Bundle.ts";
import {
  deployBundle,
  requiredSecretsOf,
  type BundleMetadata,
  type Module,
} from "./internal/Deploy.ts";
import { isRecorded } from "./internal/Recorded.ts";
import { bundleMetadataOf, metadataOf, secretNamesOf } from "./internal/WorkerMetadata.ts";
import { compatibilityDateOf, MIN_COMPATIBILITY_DATE, moduleType } from "./Metadata.ts";
import { unsupportedProps, Worker } from "./Worker.ts";

type WorkerProps = Worker["Props"];
type WorkerBindings = readonly ResourceBinding<Worker["Binding"]>[];

/** The domain apps are served under on Sproutboat Cloud. */
const DEFAULT_APP_DOMAIN = "sproutboat.app";

/** What Sproutboat Cloud reports as the sender of a bundle (`build.client`). */
const CLIENT = { name: "alchemy" } as const;

const emptyHash = { bundle: undefined };

const unwrap = (value: unknown): unknown =>
  Redacted.isRedacted(value) ? Redacted.value(value) : value;

const refusal = (id: string, refused: readonly string[]) =>
  Effect.fail(
    new UnsupportedWorkerConfig({
      message: `Worker "${id}" cannot be deployed to Sproutboat Cloud: ${refused.join("; ")}`,
    }),
  );

/** The hash of what is uploaded beside the code, secret values included: a change to any of it is an update. */
const metadataHashOf = (metadata: unknown) =>
  sha256Object(JSON.parse(JSON.stringify(metadata, (_key, value) => unwrap(value))));

/**
 * The Sproutboat provider for `Sproutboat.Worker`.
 *
 * Alchemy builds the Worker with the same source builder the Cloudflare
 * provider runs (Rolldown for `main`, the framework sources, `bundle: false`),
 * so a Worker deploys to Sproutboat Cloud with the code it has
 * for Cloudflare. The build output is uploaded as it is, as the modules of a
 * `kind: "bundle"` build together with the metadata of a Cloudflare script
 * upload; there is no CLI step.
 */
export const LiveWorkerProvider = () =>
  Provider.effect(
    Worker,
    Effect.gen(function* () {
      const stack = yield* Stack;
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

      const buildInput = (id: string, props: WorkerProps) =>
        buildInputOf({ id, props, stack: { name: stack.name, stage: stack.stage } });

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
          url,
          urls: [url],
          durableObjectNamespaces: Object.fromEntries(
            params.durableObjectClasses.map((className) => [className, className]),
          ),
          teamId: params.team.id,
          crons: params.crons,
          secretNames: params.secretNames,
          hash: params.hash,
        };
      };

      return {
        stables: ["workerId", "workerName", "teamId", "url", "urls"],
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
          const owner = yield* team(project);
          // The recorded app is the one this stack created. An app of that name on another team (the key was swapped), or one
          // created again after the recorded one was deleted, is not: it is reported as unowned, so only `--adopt` takes it.
          if (output !== undefined && isRecorded(output, owner, app)) {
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

        diff: Effect.fn(function* ({ id, news: desired, olds, output, newBindings }) {
          const news = stripEffects(desired);
          if (!isResolved(news)) return undefined;
          const project = output?.workerName ?? (yield* resolveName(id, olds?.name));
          const nextName = news.name ?? project;
          if (nextName !== project) return { action: "replace" } as const;
          if (output === undefined) return undefined;
          // What Sproutboat Cloud has no equivalent for fails the plan, before any other resource of the stack is applied.
          // (A first deploy has no `diff`: its props are refused when the Worker is declared, and its bindings in `reconcile`.)
          const unsupported = unsupportedProps(news);
          if (unsupported.length > 0) return yield* refusal(id, unsupported);
          if (!Array.isArray(newBindings) || !isResolved(newBindings)) return undefined;
          const planned = metadataOf({
            props: news,
            bindings: newBindings as WorkerBindings,
            project,
          });
          if (planned.unsupported.length > 0) return yield* refusal(id, planned.unsupported);

          // `stripEffects` keeps plain data only, so it drops the hook
          // functions of `build` plugins. Hashing builds the bundle, which
          // needs them as written.
          const bundle = yield* buildInput(
            id,
            (desired as WorkerProps).build === undefined
              ? news
              : { ...news, build: (desired as WorkerProps).build },
          ).pipe(Effect.flatMap(buildBundle));
          if (bundle.hash !== output.hash?.bundle) return { action: "update" } as const;
          const metadata = yield* metadataHashOf(planned);
          return output.hash?.metadata === metadata
            ? ({ action: "noop" } as const)
            : ({ action: "update" } as const);
        }),

        reconcile: Effect.fn(function* ({ id, news, output, bindings, session }) {
          // Observe: who owns the key, and what the app is called.
          const project = output?.workerName ?? (yield* resolveName(id, news.name));
          const owner = yield* team();
          const existing = yield* observe(project);
          if (output !== undefined && output.teamId !== owner.id) {
            // The key belongs to another team than the one this Worker was
            // deployed with. When the new team already has an app of that name,
            // this stack never created it: building over it would overwrite its
            // code and secrets. Refuse, as `delete` does.
            if (existing !== undefined) {
              return yield* new WrongTeam({
                project,
                expected: output.teamId,
                actual: owner.id,
                message: `Worker "${id}" was deployed to team ${output.teamId}, and this key belongs to team ${owner.id} (${owner.slug}), which already has an app named "${project}" that this stack did not create. Refusing to deploy over it: use the key of team ${output.teamId}, give the Worker another \`name\`, or remove the Worker's row from this stack's state (\`alchemy state\`) before a fresh deploy that \`--adopt\` then governs.`,
              });
            }
            // The new team has no such app. A replacement cannot move the app (the old generation's delete would run with the
            // new key and target the new team's app of the same name), so the old app stays where it is and the deploy
            // continues on the new team.
            yield* Effect.logWarning(
              `Worker "${id}" was deployed to team ${output.teamId}, and this key belongs to team ${owner.id} (${owner.slug}). It now deploys to ${owner.slug}; the app on team ${output.teamId} is not deleted.`,
            );
          }
          if (
            output !== undefined &&
            output.teamId === owner.id &&
            existing !== undefined &&
            !isRecorded(output, owner, existing)
          ) {
            // Same team, but the app of this name has another id: the recorded app was deleted and created again out of band.
            // Building over it would overwrite code and secrets this stack never made. Refuse before any build.
            return yield* new NotRecordedApp({
              project,
              expected: output.workerId,
              actual: existing.app_id,
              message: `Worker "${id}" recorded app "${project}" with id ${output.workerId}, but the app on team ${owner.id} (${owner.slug}) now has id ${existing.app_id ?? "unknown"}. It was deleted and created again outside this stack, which never created the new app. Refusing to deploy over it: give the Worker another \`name\`, destroy this Worker (its record is dropped and the app is left as it is), or remove the Worker's row from state (\`alchemy state\`) before deploying again.`,
            });
          }
          const host = hostOf(existing, project, owner.slug);
          const requiredSecrets = requiredSecretsOf(existing);
          if (
            existing !== undefined &&
            (requiredSecrets === null || requiredSecrets === undefined)
          ) {
            yield* Effect.logWarning(
              `app "${project}" exists, but this API key cannot read its required_secrets list (it needs secret:list); this deploy sends an empty list and may clear it.`,
            );
          }

          const metadata = metadataOf({ props: news, bindings, project });
          const refused = [...unsupportedProps(news), ...metadata.unsupported];
          if (refused.length > 0) return yield* refusal(id, refused);

          // The Cloud refuses a bundle built for a date before
          // MIN_COMPATIBILITY_DATE. Raising it changes what the Worker runs
          // under, so say so instead of doing it silently.
          const compatibility = compatibilityDateOf(compatibilityOf(news).date);
          // Alchemy chooses its own default date; raising that is the provider
          // matching the Cloud, not overriding what the stack asked for. A date
          // the Worker declares is raised with a warning.
          if (compatibility.raisedFrom !== undefined && news.compatibility?.date !== undefined) {
            yield* Effect.logWarning(
              `Worker "${id}" sets compatibility date ${compatibility.raisedFrom}, which Sproutboat Cloud refuses; it deploys as ${compatibility.date} instead. Set a date of ${MIN_COMPATIBILITY_DATE} or later to remove this warning.`,
            );
          }

          // Build with the bundler the Cloudflare provider uses, behind Sproutboat's own entry.
          yield* session.note(`Building ${project}`, { kind: "status" });
          const built = yield* buildInput(id, news).pipe(Effect.flatMap(buildBundle));

          const modules: Module[] = [];
          const encoder = yield* Effect.sync(() => new TextEncoder());
          for (const file of built.files) {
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
            mainModule: built.files[0].path,
            project,
            stack,
          });

          const secretNames = secretNamesOf(metadata.bindings);
          const removed = (output?.secretNames ?? []).filter((name) => !secretNames.includes(name));

          // Ensure + sync: one build creates the app or updates it in place.
          yield* session.note(`Deploying ${project} (${modules.length} modules)`, {
            kind: "status",
          });
          const deploy = deployBundle({
            project,
            host,
            modules,
            metadata: wireMetadata,
            client: CLIENT,
            requiredSecrets: requiredSecrets ?? [],
          });
          let deployed = yield* deploy;

          // A secret that left `env` leaves the app too. Only the names this stack set before are touched, never a secret
          // set some other way. It goes AFTER the build, so a build that fails leaves the app as it was, with its secret.
          // The Cloud snapshots an app's secrets when a build is activated, so deleting through the secrets API alone leaves
          // the running module with the old value (verified live on 2026-12-01). The same bundle and metadata answer from
          // the Cloud's build cache, so uploading them again activates a generation with the smaller set without a new build.
          if (removed.length > 0) {
            const gone = yield* patchSecrets({ project, delete: removed }).pipe(
              Effect.as(true),
              Effect.catchTag("NotFound", () => Effect.succeed(false)),
            );
            if (gone) {
              yield* session.note(`Removing ${removed.join(", ")} from ${project}`, {
                kind: "status",
              });
              deployed = yield* deploy;
            }
          }

          const metadataHash = yield* metadataHashOf(metadata);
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
            hash: { bundle: built.hash, metadata: metadataHash },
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
          if (output.teamId !== undefined && output.teamId !== owner.id) {
            return yield* new WrongTeam({
              project: output.workerName,
              expected: output.teamId,
              actual: owner.id,
              message: `Worker "${output.workerName}" was deployed to team ${output.teamId}, but the API key belongs to team ${owner.id} (${owner.slug}). Refusing to delete the app of that name on '${owner.slug}'; run the destroy with the key of the team that deployed it.`,
            });
          }
          // Only the app this stack created. One deleted out of band and created again under the name (with another key, or by
          // hand) is someone else's.
          const found = yield* observe(output.workerName);
          if (found === undefined) return;
          if (!isRecorded(output, owner, found)) {
            yield* Effect.logWarning(
              `app "${output.workerName}" is not the app this stack created (its id is ${found.app_id}, the stack recorded ${output.workerId}); it is left alone and the stack's record is dropped.`,
            );
            return;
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
