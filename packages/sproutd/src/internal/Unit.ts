/**
 * The systemd unit that runs `sproutd serve`, and the shell steps that install
 * it, as pure functions of the install's settings.
 *
 * A stub: a later change implements it.
 *
 * @internal
 */
import { notImplemented } from "./Stub.ts";

/** What the unit and the install steps are written from. */
export interface UnitOptions {
  /** The sproutd release installed under `/opt/sproutd/<version>`. */
  readonly version: string;
  /** The address `sproutd serve` listens on. */
  readonly listen: string;
  /** Further ports apps listen on, one per app. */
  readonly extraPorts: ReadonlyArray<number>;
  readonly memoryMb?: number | undefined;
  readonly cpuMs?: number | undefined;
  readonly wallMs?: number | undefined;
  readonly reapMs?: number | undefined;
  /** Passed as `--shutdown-delay-ms`; the unit's stop timeout covers it. */
  readonly shutdownDelayMs?: number | undefined;
  /** Passes `--experimental`. */
  readonly experimental?: boolean | undefined;
}

/** The text of `/etc/systemd/system/sproutd.service`. */
export const renderUnit = (_options: UnitOptions): string => {
  throw notImplemented("renderUnit");
};
