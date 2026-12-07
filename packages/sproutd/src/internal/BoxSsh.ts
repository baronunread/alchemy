/**
 * SSH to a box we do not own (BYOC): the host key is checked, scripts run under
 * `sh` whatever the login shell is, data travels on stdin rather than on a
 * command line, and every call can have a deadline.
 *
 * The client is a superset of `@alchemy.run/hetzner`'s `SshClient` (same
 * `exec` and `scp`), so code written against that type takes it unchanged.
 * Unlike `openSshClient`, it never turns host-key checking off:
 *
 * - With a pinned `hostKey` (`"<type> <base64>"`, or a whole `known_hosts`
 *   line), `ssh` runs with `StrictHostKeyChecking=yes` against that key alone.
 * - Without one, the first connection records the key the box presents
 *   (trust on first use); the caller keeps {@link BoxSsh.hostKey} in its
 *   resource state and pins it from then on.
 *
 * A box that presents another key fails with {@link HostKeyMismatch} before
 * any script of ours runs on it.
 *
 * @internal
 */
import { createHash } from "node:crypto";
import { SshError, type SshClient, type SshExecResult } from "@alchemy.run/hetzner/Ssh";
import * as Config from "effect/Config";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { BoxUnreachable, HostKeyMismatch } from "./Errors.ts";

/** What {@link openBoxSsh} takes. */
export interface BoxSshOptions {
  /** The box's address: a host name or an IP address. */
  readonly host: string;
  /** @default "root" */
  readonly user?: string | undefined;
  /** The user's private key, in PEM. */
  readonly privateKey: string;
  /**
   * The box's host key, `"<type> <base64>"` (a `known_hosts` line is accepted
   * too). When it is unset, the key the box presents on the first connection
   * is recorded (trust on first use).
   */
  readonly hostKey?: string | undefined;
}

/** How a script is run on the box. */
export interface RunOptions {
  /** Bytes or text fed to the script's stdin (never part of a command line). */
  readonly stdin?: string | Uint8Array | undefined;
  /** Kill the SSH session and fail when the script runs longer than this. */
  readonly timeoutMs?: number | undefined;
  /** Run the script as root through `sudo -n` (for an SSH user that is not root). */
  readonly sudo?: boolean | undefined;
}

/** An SSH session to one box, with its host key checked. */
export interface BoxSsh extends SshClient {
  readonly host: string;
  /** The box's host key, `"<type> <base64>"`: the pinned one, or the one recorded on first contact. */
  readonly hostKey: string;
  /** Run a POSIX `sh` script on the box; a non-zero exit is an `SshError` carrying its stderr. */
  readonly run: (
    script: string,
    options?: RunOptions,
  ) => Effect.Effect<SshExecResult, SshError, ChildProcessSpawner.ChildProcessSpawner>;
  /**
   * Start `script` and keep its session open until the surrounding scope
   * closes, once it has printed `ready` on a line of its own. Used to hold a
   * `flock` on the box across several calls: the lock goes when the session
   * does, also when this machine dies.
   */
  readonly hold: (
    script: string,
    options: { readonly ready: string; readonly timeoutMs: number; readonly sudo?: boolean },
  ) => Effect.Effect<void, SshError, ChildProcessSpawner.ChildProcessSpawner | Scope.Scope>;
  readonly close: Effect.Effect<void>;
}

/** The name the box's key is filed under in our own `known_hosts`, whatever its address. */
const ALIAS = "sproutd-box";

/** A key type `ssh` prints in `known_hosts`. */
const KEY_TYPE =
  /^(ssh-(ed25519|rsa|dss)|ecdsa-sha2-nistp(256|384|521)|sk-(ssh-ed25519|ecdsa-sha2-nistp256)@openssh\.com)$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/** A host name or an IP address that cannot be read as an `ssh` option. */
const HOST = /^[A-Za-z0-9._:[\]%-]+$/;
/** A login name that cannot be read as an `ssh` option. */
const USER = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,31}$/;

/**
 * `"<type> <base64>"` out of a host key, a `known_hosts` line or an
 * `ssh-keyscan` line, or `undefined` when there is none.
 */
export const parseHostKey = (value: string): string | undefined => {
  const words = value.trim().split(/\s+/);
  for (let i = 0; i < words.length - 1; i++) {
    if (KEY_TYPE.test(words[i]!) && BASE64.test(words[i + 1]!)) {
      return `${words[i]} ${words[i + 1]}`;
    }
  }
  return undefined;
};

/** The `SHA256:…` fingerprint `ssh-keygen -l` prints for a `"<type> <base64>"` key. */
export const fingerprint = (hostKey: string): string => {
  const blob = Buffer.from(hostKey.split(" ")[1] ?? "", "base64");
  return `SHA256:${createHash("sha256").update(blob).digest("base64").replace(/=+$/, "")}`;
};

/** A single-quoted shell word. */
const quote = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;

/**
 * The command line `ssh` hands the login shell: `sh` decoding the script from
 * base64, so a fish or tcsh login shell sees only `[A-Za-z0-9+/=]` and plain
 * single quotes, and stdin stays free for data.
 */
const remoteCommand = (script: string, sudo: boolean): string => {
  const encoded = Buffer.from(script, "utf8").toString("base64");
  return `${sudo ? "sudo -n " : ""}sh -c 'eval "$(echo ${encoded} | base64 -d)"'`;
};

/** Whether `ssh`'s stderr says the host key did not match. */
const isHostKeyFailure = (stderr: string) =>
  /Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED|host key for .* has changed|No [A-Za-z0-9-]+ host key is known/i.test(
    stderr,
  );

/**
 * Whether `ssh`'s stderr says the box did not answer yet: a Server a host just
 * created reports itself running before its sshd accepts connections.
 */
const isNotAnsweringYet = (stderr: string) =>
  /Connection timed out|Operation timed out|Connection refused|Connection reset|No route to host|kex_exchange_identification|Connection closed by remote host/i.test(
    stderr,
  );

/**
 * What `ssh`'s stderr says about a box it could not reach, for a delete:
 *
 * - `gone`: the name no longer resolves, a definitive answer;
 * - `unreachable`: a timeout, no route, an unreachable network. A deleted
 *   Server's address looks like this, and so does a VPN that is down or a
 *   firewall that drops the deploy machine, so it is not proof on its own;
 * - `other`: anything else (a refusal, a key, a login), for the caller.
 *
 * Linux's ssh says `Connection timed out`, macOS's says `Operation timed out`.
 */
export const reachabilityOf = (stderr: string): "gone" | "unreachable" | "other" =>
  /Could not resolve hostname|Name or service not known|nodename nor servname provided/i.test(stderr)
    ? "gone"
    : /No route to host|Network is unreachable|Connection timed out|Operation timed out/i.test(stderr)
      ? "unreachable"
      : "other";

/** How long first contact keeps trying a box that does not answer yet: 8 more tries, 5 s apart. */
const FIRST_CONTACT_RETRY = Schedule.spaced("5 seconds");
const FIRST_CONTACT_RETRIES = 8;

/**
 * Open an SSH session against `host`: the key is written to a 0600 temp file,
 * and one connection is made right away, to check (or record) the host key
 * before anything else runs.
 */
export const openBoxSsh = Effect.fn(
  function* (options: BoxSshOptions) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const host = options.host;
    const user = options.user ?? "root";
    if (!HOST.test(host) || host.startsWith("-")) {
      return yield* new SshError({
        message: `'${host}' is not a host name or an IP address`,
        host,
      });
    }
    if (!USER.test(user)) {
      return yield* new SshError({ message: `'${user}' is not an SSH user name`, host });
    }
    const pinned = options.hostKey === undefined ? undefined : parseHostKey(options.hostKey);
    if (options.hostKey !== undefined && pinned === undefined) {
      return yield* new SshError({
        message:
          `hostKey for '${host}' is not an SSH host key: pass "<type> <base64>", as ` +
          `\`ssh-keyscan\` or /etc/ssh/ssh_host_ed25519_key.pub prints it.`,
        host,
      });
    }

    const dir = yield* fs.makeTempDirectory({ prefix: "alchemy-sproutd-ssh-" });
    const close = fs.remove(dir, { recursive: true }).pipe(Effect.ignore);
    const keyPath = path.join(dir, "id");
    const knownHosts = path.join(dir, "known_hosts");
    yield* fs.writeFileString(
      keyPath,
      options.privateKey.endsWith("\n") ? options.privateKey : `${options.privateKey}\n`,
      { mode: 0o600 },
    );
    yield* fs.chmod(keyPath, 0o600);
    yield* fs.writeFileString(knownHosts, pinned === undefined ? "" : `${ALIAS} ${pinned}\n`);

    const args = (strict: "yes" | "accept-new"): string[] => [
      "-i",
      keyPath,
      "-o",
      "IdentitiesOnly=yes",
      "-o",
      "BatchMode=yes",
      "-o",
      `StrictHostKeyChecking=${strict}`,
      "-o",
      `UserKnownHostsFile=${knownHosts}`,
      "-o",
      "GlobalKnownHostsFile=/dev/null",
      "-o",
      `HostKeyAlias=${ALIAS}`,
      "-o",
      "HashKnownHosts=no",
      "-o",
      "UpdateHostKeys=no",
      "-o",
      "CheckHostIP=no",
      "-o",
      "ConnectTimeout=15",
      "-o",
      "ServerAliveInterval=15",
      "-o",
      "ServerAliveCountMax=4",
      "-o",
      "LogLevel=ERROR",
      "-l",
      user,
      "--",
      host,
    ];
    let strict: "yes" | "accept-new" = pinned === undefined ? "accept-new" : "yes";

    const spawnError = (error: unknown) =>
      new SshError({ message: `ssh could not be started: ${String(error)}`, host });

    const run = (script: string, runOptions?: RunOptions) => {
      const stdin: ChildProcess.CommandInput =
        runOptions?.stdin === undefined
          ? "ignore"
          : Stream.make(
              typeof runOptions.stdin === "string"
                ? new TextEncoder().encode(runOptions.stdin)
                : runOptions.stdin,
            );
      const once = Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make(
            "ssh",
            [...args(strict), remoteCommand(script, runOptions?.sudo === true)],
            {
              stdin,
              stdout: "pipe",
              stderr: "pipe",
              detached: false,
            },
          ),
        );
        const [stdout, stderr, exitCode] = yield* Effect.all(
          [
            handle.stdout.pipe(Stream.decodeText, Stream.mkString),
            handle.stderr.pipe(Stream.decodeText, Stream.mkString),
            handle.exitCode,
          ],
          { concurrency: "unbounded" },
        );
        return { code: Number(exitCode), stdout, stderr } satisfies SshExecResult;
      }).pipe(Effect.scoped, Effect.mapError(spawnError));
      const timeoutMs = runOptions?.timeoutMs;
      const bounded =
        timeoutMs === undefined
          ? once
          : once.pipe(
              Effect.timeoutOrElse({
                duration: Duration.millis(timeoutMs),
                orElse: () =>
                  Effect.fail(
                    new SshError({
                      message: `the command on '${host}' ran longer than ${timeoutMs} ms and was stopped`,
                      host,
                    }),
                  ),
              }),
            );
      return bounded.pipe(
        Effect.flatMap((result) =>
          result.code === 0
            ? Effect.succeed(result)
            : Effect.fail(
                new SshError({
                  message: isHostKeyFailure(result.stderr)
                    ? `the host key of '${host}' changed since it was pinned`
                    : `ssh exited ${result.code}: ${
                        [result.stderr, result.stdout]
                          .map((text) => text.trim())
                          .filter((text) => text.length > 0)
                          .join("\n") || "no output"
                      }`,
                  host,
                  code: result.code,
                  stderr: result.stderr,
                }),
              ),
        ),
      );
    };

    const hold = (
      script: string,
      holdOptions: { readonly ready: string; readonly timeoutMs: number; readonly sudo?: boolean },
    ) =>
      Effect.gen(function* () {
        const handle = yield* spawner
          .spawn(
            ChildProcess.make(
              "ssh",
              [...args(strict), remoteCommand(script, holdOptions.sudo === true)],
              {
                // stdin never ends: the remote side waits on it, and sees EOF when
                // the session (and this process's scope) goes away.
                stdin: Stream.never,
                stdout: "pipe",
                stderr: "pipe",
                detached: false,
              },
            ),
          )
          .pipe(Effect.mapError(spawnError));
        const stderr = yield* handle.stderr.pipe(
          Stream.decodeText,
          Stream.mkString,
          Effect.orElseSucceed(() => ""),
          Effect.forkScoped,
        );
        const first = yield* handle.stdout.pipe(
          Stream.decodeText,
          Stream.splitLines,
          Stream.runHead,
          Effect.mapError(spawnError),
          Effect.timeoutOrElse({
            duration: Duration.millis(holdOptions.timeoutMs),
            orElse: () => Effect.succeed(Option.none<string>()),
          }),
        );
        if (Option.isSome(first) && first.value.trim() === holdOptions.ready) return;
        const text = yield* Fiber.join(stderr).pipe(
          Effect.timeoutOrElse({ duration: Duration.seconds(2), orElse: () => Effect.succeed("") }),
        );
        return yield* new SshError({
          message:
            `could not take the lock on '${host}' within ${holdOptions.timeoutMs} ms` +
            (text.trim() === "" ? "" : `: ${text.trim().split("\n").slice(-3).join(" ")}`),
          host,
          stderr: text,
        });
      });

    // First contact: check the pinned key, or record the one the box presents.
    // A box that does not answer yet (a Server just created, still booting) is
    // tried again for a while; a host key that does not match never is.
    const hello = yield* run("exit 0", { timeoutMs: 60_000 }).pipe(
      Effect.retry({
        while: (error) =>
          !isHostKeyFailure(error.stderr ?? "") && isNotAnsweringYet(error.stderr ?? ""),
        schedule: FIRST_CONTACT_RETRY,
        times: FIRST_CONTACT_RETRIES,
      }),
      Effect.result,
    );
    if (hello._tag === "Failure") {
      const error = hello.failure;
      yield* close;
      if (isHostKeyFailure(error.stderr ?? "")) {
        return yield* new HostKeyMismatch({
          host,
          expected: pinned === undefined ? undefined : fingerprint(pinned),
          message:
            `'${host}' presented a host key other than the pinned ${
              pinned === undefined ? "one" : fingerprint(pinned)
            }. Nothing was run on it. If the box was rebuilt or its key rotated on purpose, ` +
            `pass its new key as \`hostKey\`; otherwise something may be intercepting the connection.`,
        });
      }
      return yield* error;
    }
    let hostKey = pinned;
    if (hostKey === undefined) {
      const recorded = yield* fs.readFileString(knownHosts).pipe(Effect.orElseSucceed(() => ""));
      hostKey = recorded
        .split("\n")
        .map((line) => parseHostKey(line))
        .find((key): key is string => key !== undefined);
      if (hostKey === undefined) {
        yield* close;
        return yield* new SshError({
          message: `'${host}' answered, but ssh recorded no host key for it`,
          host,
        });
      }
      // From here on the recorded key is the only one accepted.
      yield* fs.writeFileString(knownHosts, `${ALIAS} ${hostKey}\n`);
      strict = "yes";
    }

    const exec = (command: string) => run(command).pipe(Effect.map((result) => result));

    const scp = (local: string | Uint8Array<ArrayBufferLike>, remote: string) =>
      Effect.gen(function* () {
        const bytes = typeof local === "string" ? yield* fs.readFile(local) : local;
        const slash = remote.lastIndexOf("/");
        const mkdir = slash > 0 ? `mkdir -p -- ${quote(remote.slice(0, slash))} && ` : "";
        yield* run(`${mkdir}cat > ${quote(remote)}`, { stdin: bytes as Uint8Array });
      }).pipe(
        Effect.mapError((error) =>
          error instanceof SshError
            ? error
            : new SshError({ message: `cannot read '${String(local)}': ${String(error)}`, host }),
        ),
      );

    return {
      host,
      hostKey,
      exec,
      scp,
      run,
      hold,
      close,
    } satisfies BoxSsh;
  },
  Effect.mapError((error) =>
    error instanceof SshError || error instanceof HostKeyMismatch
      ? error
      : new SshError({ message: `could not prepare the SSH session: ${String(error)}` }),
  ),
);

/**
 * Open a session for a delete, or resolve to `undefined` when the box is
 * gone: its name no longer resolves, or it does not answer at all and either
 * `ownsBox` says the stack created it (its Server is deleted with the stack,
 * or already was) or `SPROUTD_DELETE_UNREACHABLE=1` says to drop it anyway.
 * A box that does not answer otherwise fails with `Sproutd.BoxUnreachable`,
 * so a VPN that is down never leaves sproutd, apps and secrets on a box with
 * no state row. A changed host key stays a `Sproutd.HostKeyMismatch`;
 * anything else (a refused login) is the SSH error.
 */
export const openBoxSshForDelete = (
  options: BoxSshOptions & { readonly ownsBox?: boolean | undefined },
) =>
  openBoxSsh(options).pipe(
    Effect.map((ssh): BoxSsh | undefined => ssh),
    Effect.catchTag("Hetzner.SshError", (error) =>
      Effect.gen(function* () {
        const stderr = error.stderr ?? error.message;
        const kind = reachabilityOf(stderr);
        if (kind === "gone") return undefined;
        if (kind === "unreachable") {
          const force = yield* Config.Boolean("SPROUTD_DELETE_UNREACHABLE").pipe(
            Config.withDefault(false),
            Effect.orElseSucceed(() => false),
          );
          if (options.ownsBox === true || force) return undefined;
          return yield* new BoxUnreachable({
            host: options.host,
            stderr: stderr.trim().split("\n").slice(-3).join("\n"),
            message:
              `'${options.host}' did not answer SSH (${stderr.trim().split("\n").at(-1)}). A timeout is ` +
              `not proof the box is gone: a VPN that is down or a firewall that drops this machine ` +
              `looks the same, and sproutd, its apps and their secrets would stay on it. Reach the ` +
              `box and delete again, or set SPROUTD_DELETE_UNREACHABLE=1 to drop it from state anyway.`,
          });
        }
        return yield* error;
      }),
    ),
  );
