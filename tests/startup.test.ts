import { describe, it, expect } from "vitest";
import { jitteredDelayMs, paceStartup, RestartPacer } from "../src/startup";

/** A controllable clock: read via now(), move forward via advance(). */
function clock(start = 0): { now: () => number; advance: (ms: number) => void } {
  let t = start;
  return { now: () => t, advance: (ms) => (t += ms) };
}

/** A no-op sleep that records every requested duration (never actually waits). */
function recordingSleep(): { sleep: (ms: number) => Promise<void>; calls: number[] } {
  const calls: number[] = [];
  return {
    sleep: (ms) => {
      calls.push(ms);
      return Promise.resolve();
    },
    calls,
  };
}

describe("jitteredDelayMs", () => {
  it("stays within [min, max] and maps the RNG endpoints", () => {
    expect(jitteredDelayMs(1000, 4000, () => 0)).toBe(1000);
    expect(jitteredDelayMs(1000, 4000, () => 0.5)).toBe(2500);
    expect(jitteredDelayMs(1000, 4000, () => 0.999_999)).toBeLessThanOrEqual(4000);
    expect(jitteredDelayMs(1000, 4000, () => 0.999_999)).toBeGreaterThan(3990);
  });

  it("throws if max < min", () => {
    expect(() => jitteredDelayMs(4000, 1000)).toThrow();
  });
});

describe("paceStartup", () => {
  it("waits a jittered settle delay within bounds before returning it", async () => {
    const { sleep, calls } = recordingSleep();
    const ms = await paceStartup({ rng: () => 0.5, sleep }, 1_500, 4_000);
    expect(ms).toBe(2_750);
    expect(calls).toEqual([2_750]);
  });
});

describe("RestartPacer", () => {
  const opts = { baseGapMs: 5_000, maxGapMs: 300_000, churnWindowMs: 60_000 };
  const mid = () => 0.5; // jitter factor 0.8 + 0.4*0.5 = 1.0 (exact target)

  it("never waits on the first start", async () => {
    const { sleep, calls } = recordingSleep();
    const pacer = new RestartPacer({ rng: mid, sleep, now: clock().now }, opts);
    expect(await pacer.waitBeforeStart()).toBe(0);
    expect(calls).toEqual([]);
  });

  it("escalates spacing on a crash-loop and caps at maxGap", async () => {
    const c = clock();
    const { sleep } = recordingSleep();
    const pacer = new RestartPacer({ rng: mid, sleep, now: c.now }, opts);

    await pacer.waitBeforeStart(); // start #1 → 0, lastStart=0
    const waits: number[] = [];
    for (let i = 0; i < 8; i += 1) {
      c.advance(1_000); // quick restart: 1s since last start (< churn window)
      waits.push(await pacer.waitBeforeStart());
    }

    // target = min(5000 * 2^churn, 300000), minus the 1s already elapsed.
    expect(waits[0]).toBe(10_000 - 1_000); // churn 1 → 10s
    expect(waits[1]).toBe(20_000 - 1_000); // churn 2 → 20s
    expect(waits[2]).toBe(40_000 - 1_000); // churn 3 → 40s
    // Later restarts saturate at the cap and stay there.
    const last = waits[waits.length - 1];
    expect(last).toBe(300_000 - 1_000);
    expect(Math.max(...waits)).toBeLessThanOrEqual(300_000);
  });

  it("resets to baseline after a healthy gap", async () => {
    const c = clock();
    const { sleep } = recordingSleep();
    const pacer = new RestartPacer({ rng: mid, sleep, now: c.now }, opts);

    await pacer.waitBeforeStart(); // #1
    c.advance(1_000);
    await pacer.waitBeforeStart(); // #2 churn=1
    c.advance(1_000);
    await pacer.waitBeforeStart(); // #3 churn=2

    // A long, healthy gap resets churn and needs no wait (already past baseGap).
    c.advance(120_000);
    expect(await pacer.waitBeforeStart()).toBe(0);

    // The next quick restart starts escalation over from base (churn=1 → 10s).
    c.advance(1_000);
    expect(await pacer.waitBeforeStart()).toBe(10_000 - 1_000);
  });

  it("applies ±20% jitter at the RNG extremes", async () => {
    const runWithRng = async (rng: () => number): Promise<number> => {
      const { sleep } = recordingSleep();
      const pacer = new RestartPacer({ rng, sleep, now: clock().now }, opts);
      await pacer.waitBeforeStart(); // #1, elapsed stays 0 (clock frozen)
      return pacer.waitBeforeStart(); // #2 churn=1, target 10s, elapsed 0
    };
    expect(await runWithRng(() => 0)).toBe(8_000); // 0.8 * 10s
    expect(await runWithRng(() => 0.999_999)).toBeGreaterThan(11_990); // ~1.2 * 10s
    expect(await runWithRng(() => 0.999_999)).toBeLessThanOrEqual(12_000);
  });
});
