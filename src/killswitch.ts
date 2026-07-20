/**
 * M5 · T5.2 — Local runaway-control kill-switch (NOT ban-related).
 *
 * A dead-simple, presence-based operator brake: drop a sentinel file into a watched
 * directory and the collector reacts on its next poll. Two signals:
 *   - `STOP`  present → shut the collector down gracefully.
 *   - `PAUSE` present → stop forwarding until the file is removed.
 *
 * This is purely a control over OUR OWN process (a way to halt a runaway loop or
 * pause during maintenance); it sends nothing to Discord and has no bearing on the
 * account. `check()` is synchronous — it just asks the filesystem whether each
 * sentinel exists right now — so the entrypoint can cheaply poll it on an interval.
 *
 * The existence check is injectable (`exists`, defaulting to `existsSync`) so tests
 * can drive it without touching disk; the default still works against a real temp dir.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";

/** Sentinel filenames, watched inside the kill-switch directory. */
export const PAUSE_FILE = "PAUSE";
export const STOP_FILE = "STOP";

/** The current state derived from which sentinel files are present. */
export interface KillSwitchState {
  paused: boolean;
  stopped: boolean;
}

/** Injectable seam so tests need no real files. Defaults to `existsSync`. */
export interface KillSwitchDeps {
  /** Returns whether the given path exists. Defaults to `node:fs` `existsSync`. */
  exists?: (path: string) => boolean;
}

/**
 * Presence-based switch over `${dir}/PAUSE` and `${dir}/STOP`. Holds no state of its
 * own: every `check()` re-reads the filesystem, so removing a sentinel clears its
 * signal on the next poll. The entrypoint owns the polling loop and any timers.
 */
export class KillSwitch {
  private readonly pausePath: string;
  private readonly stopPath: string;
  private readonly exists: (path: string) => boolean;

  constructor(dir: string, deps: KillSwitchDeps = {}) {
    this.pausePath = join(dir, PAUSE_FILE);
    this.stopPath = join(dir, STOP_FILE);
    this.exists = deps.exists ?? existsSync;
  }

  /** Report whether the PAUSE / STOP sentinels currently exist. */
  check(): KillSwitchState {
    return {
      paused: this.exists(this.pausePath),
      stopped: this.exists(this.stopPath),
    };
  }
}
