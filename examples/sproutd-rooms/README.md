# sproutd rooms

Chat rooms on sproutd, a runtime that hosts many Workers on one Linux server:
a Worker and a Durable Object class, on one Hetzner Cloud Server.

It is the [workerd rooms](../workerd-rooms) example with the pool swapped.
`src/room.ts` and `src/api.ts` are the same files, byte for byte.

- `src/room.ts`: a `Workerd.DurableObject`. Each room is one instance, with
  its messages in the instance's own SQLite database.
- `src/api.ts`: a `Workerd.Worker` that hosts the class and calls a room by
  name.
- `src/cluster.ts`: the pool the Worker runs on.

## The two-line diff

`src/cluster.ts` loses the bucket and the workerd pool, and gains one sproutd
pool:

```diff
-import * as WorkerdDocker from "@alchemy.run/workerd/Docker";
-import * as Layer from "effect/Layer";
-
-// The bucket the pool's instances share: a store on the local Docker swarm.
-export const Bucket = WorkerdDocker.VersityBucket("State");
-
-export const Default = WorkerdDocker.SwarmPool("Default", { replicas: 3 }).pipe(
-  Layer.provide(Bucket),
-);
+import * as SproutdHetzner from "@alchemy.run/sproutd/Hetzner";
+
+// One Hetzner Server that runs sproutd, and every Worker of the stack on it.
+// There is no bucket: sproutd keeps each app's data on the Server's disk.
+// cpx22 is not the cheapest type (cx23 is), but cx23 is usually out of stock.
+export const Default = SproutdHetzner.Server("Default", { serverType: "cpx22", location: "nbg1" });
```

`alchemy.run.ts` gains the sproutd provider beside Hetzner's and workerd's:

```diff
-providers: Layer.mergeAll(Docker.providers(), Workerd.providers()),
+providers: Layer.mergeAll(Hetzner.providers(), Workerd.providers(), Sproutd.providers()),
```

Nothing in `room.ts` or `api.ts` changes: the pool is a Layer, and the Worker
is given it in its own `Effect.provide`.

The platform changes with the pool here: `workerd-rooms` runs on the local
Docker swarm, and this example on a Hetzner Server, because sproutd's Docker
pool is coming and not available yet. The change of pool is the
line that matters: `WorkerdDocker.SwarmPool` and its bucket become one
`SproutdHetzner.Server`, and the Worker is untouched.

## Run it

You need a Hetzner Cloud token: alchemy asks for it on the first deploy and
keeps it in the profile. sproutd's open mode runs code you trust: it is not a
sandbox, and every app runs as the same `sproutd` user.

```sh
pnpm alchemy deploy
```

The first deploy takes a few minutes: it creates the Server, installs sproutd,
compiles the Worker on your machine and copies it to the box. It prints the
Worker's URL with a port per Worker, but that port is not served yet: reach
the app through sproutd's listener on port 8787, with its hostname as the
`Host` header. With no `routes` in its configuration, the hostname is the
Worker's name under `.localhost`.

Post to a room and read it back, substituting the Server's address and the
app's hostname:

```sh
# The app's hostname is its name under `.localhost` unless it sets `routes`.
BASE=http://<server-address>:8787
APP=<app-name>

curl -X POST -H "Host: $APP.localhost" "$BASE/rooms/lobby?author=sam" -d "hello"
curl -H "Host: $APP.localhost" "$BASE/rooms/lobby"
```

Every request reaches the one box. The room runs in the Worker's process, so
the history is the same for every request.

```sh
pnpm alchemy destroy
```

This deletes the Server, and the rooms' data with it. To keep a deploy between
runs, leave out `destroy`.
