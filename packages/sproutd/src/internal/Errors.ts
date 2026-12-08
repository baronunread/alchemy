/**
 * The typed errors of the sproutd pool. Every refusal is raised while the
 * pool plans, naming the Worker and the binding, before anything is
 * created. They are re-exported from the package root so a caller can
 * catch each by its tag.
 *
 * @module
 */
import * as Data from "effect/Data";

/** A pool option sproutd does not support: more than one box, a cluster bucket or TLS. */
export class PoolOptionRefused extends Data.TaggedError("Sproutd.PoolOptionRefused")<{
  /** The pool's logical id. */
  readonly pool: string;
  /** The option that was refused. */
  readonly option: string;
  readonly message: string;
}> {}

/** A Worker binding that open sproutd has no engine for, or does not serve yet. */
export class BindingRefused extends Data.TaggedError("Sproutd.BindingRefused")<{
  /** The Worker's logical id. */
  readonly worker: string;
  /** The binding's name on the Worker. */
  readonly binding: string;
  /** The binding's `WorkerBinding.type`. */
  readonly type: string;
  readonly message: string;
}> {}

/** A Worker feature sproutd does not run: tails, outbound Workers, a named deployment. */
export class WorkerFeatureRefused extends Data.TaggedError("Sproutd.WorkerFeatureRefused")<{
  /** The Worker's logical id. */
  readonly worker: string;
  /** The feature that was refused. */
  readonly feature: string;
  readonly message: string;
}> {}

/**
 * Two Workers of one pool bind the same KV, D1 or R2 name. sproutd keeps
 * each app's data private to it, where workerd shares it by name.
 */
export class SharedDataRefused extends Data.TaggedError("Sproutd.SharedDataRefused")<{
  /** The data's kind: `kv_namespace`, `d1` or `r2_bucket`. */
  readonly type: string;
  /** The name both Workers bind. */
  readonly dataName: string;
  /** The logical ids of the Workers that bind it. */
  readonly workers: ReadonlyArray<string>;
  readonly message: string;
}> {}

/** A Durable Object namespace whose class lives in another Worker. */
export class CrossWorkerObjectRefused extends Data.TaggedError("Sproutd.CrossWorkerObjectRefused")<{
  /** The Worker's logical id. */
  readonly worker: string;
  /** The binding's name on the Worker. */
  readonly binding: string;
  /** The name of the Worker that holds the class. */
  readonly scriptName: string;
  readonly message: string;
}> {}

/**
 * A queue bound by two Workers of one pool. sproutd keeps every queue
 * private to its app, so a producer in one Worker and a consumer in another
 * would send messages that are never delivered.
 */
export class CrossWorkerQueueRefused extends Data.TaggedError("Sproutd.CrossWorkerQueueRefused")<{
  /** The queue's name. */
  readonly queue: string;
  /** The logical ids of the Workers that send to it. */
  readonly producers: ReadonlyArray<string>;
  /** The logical ids of the Workers that consume it. */
  readonly consumers: ReadonlyArray<string>;
  readonly message: string;
}> {}

/** Every typed refusal the pool raises while it plans. */
export type SproutdRefusal =
  | PoolOptionRefused
  | BindingRefused
  | WorkerFeatureRefused
  | SharedDataRefused
  | CrossWorkerObjectRefused
  | CrossWorkerQueueRefused;

/** The box is not one sproutd installs on: not Linux, not x86-64, or without systemd. */
export class UnsupportedBox extends Data.TaggedError("Sproutd.UnsupportedBox")<{
  /** The box's address. */
  readonly host: string;
  /** What `uname -sm` printed, when it ran. */
  readonly platform?: string | undefined;
  readonly message: string;
}> {}

/** The SSH user is neither root nor allowed passwordless `sudo`. */
export class PrivilegeRequired extends Data.TaggedError("Sproutd.PrivilegeRequired")<{
  readonly host: string;
  readonly user: string;
  readonly message: string;
}> {}

/** A download's SHA-256 is not the pinned one, or no checksum is pinned for its version. */
export class ChecksumError extends Data.TaggedError("Sproutd.ChecksumError")<{
  /** What was downloaded: `release` or `kit`. */
  readonly artifact: string;
  readonly version: string;
  /** The pinned checksum, when there is one. */
  readonly expected?: string | undefined;
  readonly actual?: string | undefined;
  readonly message: string;
}> {}

/** Installing or restarting sproutd on the box failed. */
export class InstallFailed extends Data.TaggedError("Sproutd.InstallFailed")<{
  readonly host: string;
  /** The step that failed. */
  readonly step: string;
  /** The last lines of the box's journal, when the service did not start. */
  readonly journal?: string | undefined;
  /**
   * The release the box was rolled back to, when the new one did not answer
   * `/ready` and the last release that did is serving again.
   */
  readonly rolledBackTo?: string | undefined;
  readonly message: string;
}> {}

/**
 * A Docker pool's new container did not answer `GET /ready` in time. Docker
 * replaces a container delete-first, so the previous one is already gone: the
 * failed container was removed and nothing serves until the next deploy.
 */
export class ContainerNotReady extends Data.TaggedError("Sproutd.ContainerNotReady")<{
  /** The pool's logical id. */
  readonly pool: string;
  /** The container that was started. */
  readonly container: string;
  /** The URL that was probed. */
  readonly url: string;
  /** How long the deploy waited, in seconds. */
  readonly timeoutSeconds: number;
  /** The last lines of the container's log. */
  readonly logs: string;
  readonly message: string;
}> {}

/** The compile kit does not run on this machine. `compile: "box"` compiles on the server instead. */
export class KitHostUnsupported extends Data.TaggedError("Sproutd.KitHostUnsupported")<{
  /** The running host, as `<platform>-<arch>`. */
  readonly host: string;
  /** The hosts the kit's manifest lists. */
  readonly supported: ReadonlyArray<string>;
  readonly message: string;
}> {}

/** The kit's compile refused an app, with a reason for each. */
export class CompileRefused extends Data.TaggedError("Sproutd.CompileRefused")<{
  /** The Worker's logical id. */
  readonly worker: string;
  /** One reason per JSON line the kit wrote to stderr. */
  readonly reasons: ReadonlyArray<string>;
  readonly message: string;
}> {}

/** The kit's compile crashed. */
export class CompileFailed extends Data.TaggedError("Sproutd.CompileFailed")<{
  /** The Worker's logical id. */
  readonly worker: string;
  readonly exitCode: number;
  /** The last lines of the compile's stderr. */
  readonly stderr: string;
  readonly message: string;
}> {}

/** Shipping an app to the box failed: the upload, the symlink swap, the reload or the probe. */
export class AppsSyncFailed extends Data.TaggedError("Sproutd.AppsSyncFailed")<{
  readonly host: string;
  /** The app's name, when the failure is one app's. */
  readonly app?: string | undefined;
  /** The step that failed. */
  readonly step: string;
  readonly message: string;
}> {}

/** A D1 migration failed to apply. */
export class MigrationFailed extends Data.TaggedError("Sproutd.MigrationFailed")<{
  /** The D1 binding's name. */
  readonly binding: string;
  /** The migration's id. */
  readonly migration: string;
  readonly message: string;
}> {}

/**
 * The box presented an SSH host key other than the one pinned for it (the
 * `hostKey` prop, or the key recorded on first contact and kept in state).
 * Nothing was run on it.
 */
export class HostKeyMismatch extends Data.TaggedError("Sproutd.HostKeyMismatch")<{
  /** The box's address. */
  readonly host: string;
  /** The `SHA256:…` fingerprint of the pinned key. */
  readonly expected?: string | undefined;
  readonly message: string;
}> {}

/**
 * The box is claimed by another sproutd pool (another stack, stage or pool
 * names it in `/opt/sproutd/.owner`). One box hosts one pool: each pool owns
 * every app in the watched folder and the one `sproutd.service`, so a second
 * one would remove the first one's apps. Nothing was changed.
 */
export class BoxClaimed extends Data.TaggedError("Sproutd.BoxClaimed")<{
  /** The box's address. */
  readonly host: string;
  /** The pool that claims the box. */
  readonly owner: string;
  /** The pool that was refused. */
  readonly claimant: string;
  readonly message: string;
}> {}

/**
 * The box did not answer SSH at delete time, and nothing says it is gone: a
 * timeout, no route or an unreachable network is also what a VPN that is down
 * or a firewall that drops the deploy machine looks like. Its state row is
 * kept. Set `SPROUTD_DELETE_UNREACHABLE=1` to drop it anyway, when you know
 * the box is gone or will be wiped.
 */
export class BoxUnreachable extends Data.TaggedError("Sproutd.BoxUnreachable")<{
  /** The box's address. */
  readonly host: string;
  /** The last lines of ssh's stderr. */
  readonly stderr: string;
  readonly message: string;
}> {}
