import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { storeRemovedWarning } from "../internal/Leftover.ts";
import { resolveName } from "../internal/Named.ts";
import type { Providers } from "../Providers.ts";

export interface NamespaceProps {}

export interface Namespace extends Resource<
  "Sproutboat.KV.Namespace",
  NamespaceProps,
  {
    /** The namespace's name, from the stack, stage and logical id. */
    namespaceName: string;
  },
  never,
  Providers
> {}

/**
 * A KV namespace on Sproutboat Cloud: a key-value store a Worker reaches
 * through a binding.
 *
 * A namespace is a binding. Sproutboat stores data per app, under the
 * binding's name, and sharing a store between apps is not supported yet. So
 * the resource creates nothing on its own: the namespace exists once a Worker
 * that binds it is deployed, and two Workers that bind the same namespace get
 * two separate namespaces. Bind a namespace from one Worker.
 *
 * A destroy deletes the app, not this data, and there is no API to delete it yet. It stays under
 * the app's name and the binding's name and counts toward the team's storage limit. A Worker
 * with a fixed `name` reads it again when deployed again; one with a generated name starts
 * empty. Renaming the binding, or the Worker's `name`, starts empty too.
 *
 * Declare it as you would `Cloudflare.KV.Namespace`: the capability names
 * (`ReadWriteNamespace`, `ReadNamespace`, `WriteNamespace`) and the client
 * are the same.
 *
 * ### Creating a namespace
 * **Example:** A namespace for sessions
 * ```typescript
 * export const Sessions = Sproutboat.KV.Namespace("Sessions");
 * ```
 *
 * ### Reading and writing
 * **Example:** Binding it in a Worker
 * ```typescript
 * export default class Api extends Sproutboat.Worker<Api>()(
 *   "Api",
 *   { main: import.meta.url },
 *   Effect.gen(function* () {
 *     const sessions = yield* Sproutboat.KV.ReadWriteNamespace(Sessions);
 *     return {
 *       fetch: Effect.gen(function* () {
 *         yield* sessions.put("user-42", "signed-in");
 *         return HttpServerResponse.text((yield* sessions.get("user-42")) ?? "none");
 *       }),
 *     };
 *   }).pipe(Effect.provide(Sproutboat.KV.ReadWriteNamespaceBinding)),
 * ) {}
 * ```
 *
 * **Example:** In a Worker written without Effect
 * ```typescript
 * export const Legacy = Sproutboat.Worker("Legacy", {
 *   main: "./src/worker.ts",
 *   env: { SESSIONS: Sproutboat.KV.Namespace("Sessions") },
 * });
 * ```
 *
 * @resource
 * @product KV
 * @category Storage & Databases
 */
export const Namespace = Resource<Namespace>("Sproutboat.KV.Namespace");

export const NamespaceProvider = () =>
  Provider.succeed(Namespace, {
    stables: ["namespaceName"],
    reconcile: ({ id, output }) =>
      resolveName({ id, given: undefined, current: output?.namespaceName }).pipe(
        Effect.map((namespaceName) => ({ namespaceName })),
      ),
    delete: ({ id }) => storeRemovedWarning("KV Namespace", id),
  });
