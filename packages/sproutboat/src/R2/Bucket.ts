import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { storeRemovedWarning } from "../internal/Leftover.ts";
import { resolveName } from "../internal/Named.ts";
import type { Providers } from "../Providers.ts";

export interface BucketProps {}

export interface Bucket extends Resource<
  "Sproutboat.R2.Bucket",
  BucketProps,
  {
    /** The bucket's name, from the stack, stage and logical id. */
    bucketName: string;
  },
  never,
  Providers
> {}

/**
 * An R2 bucket on Sproutboat Cloud: an object store a Worker reaches through
 * a binding.
 *
 * A bucket is a binding. Sproutboat stores data per app, under the binding's
 * name, and sharing a store between apps is not supported yet. So the resource
 * creates nothing on its own: the bucket exists once a Worker that binds it is
 * deployed, and two Workers that bind the same bucket get two separate
 * buckets. Bind a bucket from one Worker.
 *
 * A destroy deletes the app, not this data, and there is no API to delete it yet. It stays under
 * the app's name and the binding's name and counts toward the team's storage limit. A Worker
 * with a fixed `name` reads it again when deployed again; one with a generated name starts
 * empty. Renaming the binding, or the Worker's `name`, starts empty too.
 *
 * The capability names (`ReadWriteBucket`, `ReadBucket`, `WriteBucket`) and
 * the client are those of `Cloudflare.R2`.
 *
 * ### Creating a bucket
 * **Example:** A bucket for uploads
 * ```typescript
 * export const Uploads = Sproutboat.R2.Bucket("Uploads");
 * ```
 *
 * ### Reading and writing
 * **Example:** Binding it in a Worker
 * ```typescript
 * export default class Api extends Sproutboat.Worker<Api>()(
 *   "Api",
 *   { main: import.meta.url },
 *   Effect.gen(function* () {
 *     const bucket = yield* Sproutboat.R2.ReadWriteBucket(Uploads);
 *     return {
 *       fetch: Effect.gen(function* () {
 *         yield* bucket.put("hello.txt", "Hello, world!");
 *         return HttpServerResponse.text("stored");
 *       }),
 *     };
 *   }).pipe(Effect.provide(Sproutboat.R2.ReadWriteBucketBinding)),
 * ) {}
 * ```
 *
 * @resource
 * @product R2
 * @category Storage & Databases
 */
export const Bucket = Resource<Bucket>("Sproutboat.R2.Bucket");

export const BucketProvider = () =>
  Provider.succeed(Bucket, {
    stables: ["bucketName"],
    reconcile: ({ id, output }) =>
      resolveName({ id, given: undefined, current: output?.bucketName }).pipe(
        Effect.map((bucketName) => ({ bucketName })),
      ),
    delete: ({ id }) => storeRemovedWarning("R2 Bucket", id),
  });
