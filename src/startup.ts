/**
 * M3 · T3.5 — Human-paced startup (ban-risk / Fable-owned).
 *
 * WHY this is ban-risk: a real person opens Discord and their client connects a
 * moment later; they do not relaunch-and-reconnect in a tight machine loop. If the
 * collector navigates the instant its process starts — and especially if it churns
 * the session (rapid relaunch/reconnect after a crash) — the cadence looks automated,
 * which is exactly the kind of signal that gets an account flagged. Nothing here
 * transmits to Discord; it only *delays* our own actions so their rhythm looks human:
 *   - a randomized settle pause before the first navigation, and
 *   - jittered, escalating spacing between session (re)starts so a crash-loop can't
 *     hammer Discord with a robotic reconnect beat.
 *
 * All non-determinism is injectable (`rng`, `sleep`, `now`) so this is testable;
 * production defaults use Math.random, real timers, and Date.now.
 */

/** Injectable seams so pacing is deterministic under test. */
export interface PacingDeps {
  /** Uniform random in [0, 1). Defaults to Math.random. */
  rng?: () => number;
  /** Async delay. Defaults to a real timer; tests pass a recording no-op. */
  sleep?: (ms: number) => Promise<void>;
  /** Current epoch ms. Defaults to Date.now; tests pass a controllable clock. */
  now?: () => number;
}

const realSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** A uniformly random whole-millisecond delay in [minMs, maxMs] — human-like spread, never a fixed beat. */
export function jitteredDelayMs(minMs: number, maxMs: number, rng: () => number = Math.random): number {
  if (maxMs < minMs) throw new Error(`jitteredDelayMs: maxMs (${maxMs}) < minMs (${minMs})`);
  return Math.round(minMs + (maxMs - minMs) * rng());
}

/**
 * Pause a human-like moment before the FIRST navigation to Discord, so we don't
 * connect the instant the process launches. Resolves to the milliseconds waited.
 */
export async function paceStartup(deps: PacingDeps = {}, minMs = 1_500, maxMs = 4_000): Promise<number> {
  const ms = jitteredDelayMs(minMs, maxMs, deps.rng ?? Math.random);
  await (deps.sleep ?? realSleep)(ms);
  return ms;
}

export interface RestartPacerOptions {
  /** Baseline spacing between (re)starts. Default 5s. */
  baseGapMs?: number;
  /** Ceiling on escalated spacing during a crash-loop. Default 5min. */
  maxGapMs?: number;
  /** A restart within this window of the previous one counts as churn. Default 60s. */
  churnWindowMs?: number;
}

/**
 * Spaces out session (re)starts so repeated relaunches don't form a robotic rhythm.
 * A healthy restart (long gap since the last) waits only ~baseGap; back-to-back
 * restarts (a crash-loop) escalate the required gap exponentially, capped at maxGap,
 * with ±20% jitter on every wait so the cadence is never mechanically exact.
 */
export class RestartPacer {
  private readonly rng: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly baseGapMs: number;
  private readonly maxGapMs: number;
  private readonly churnWindowMs: number;

  private lastStartAt: number | null = null;
  private churn = 0;

  constructor(deps: PacingDeps = {}, opts: RestartPacerOptions = {}) {
    this.rng = deps.rng ?? Math.random;
    this.sleep = deps.sleep ?? realSleep;
    this.now = deps.now ?? Date.now;
    this.baseGapMs = opts.baseGapMs ?? 5_000;
    this.maxGapMs = opts.maxGapMs ?? 300_000;
    this.churnWindowMs = opts.churnWindowMs ?? 60_000;
  }

  /**
   * Wait long enough before the next (re)start that our restarts don't look automated,
   * then record the start. The first call never waits — {@link paceStartup} covers the
   * initial settle. Returns the milliseconds actually slept.
   */
  async waitBeforeStart(): Promise<number> {
    const t = this.now();
    if (this.lastStartAt === null) {
      this.lastStartAt = t;
      return 0;
    }

    const elapsed = t - this.lastStartAt;
    // Reset on a healthy gap; escalate when restarts come faster than the churn window.
    this.churn = elapsed < this.churnWindowMs ? this.churn + 1 : 0;

    const target = Math.min(this.baseGapMs * 2 ** this.churn, this.maxGapMs);
    const jittered = Math.round(target * (0.8 + 0.4 * this.rng()));
    const wait = Math.max(0, jittered - elapsed); // credit time already elapsed since the last start

    if (wait > 0) await this.sleep(wait);
    this.lastStartAt = this.now();
    return wait;
  }
}
