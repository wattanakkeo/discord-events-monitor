import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it, expect } from "vitest";
import { KillSwitch, PAUSE_FILE, STOP_FILE } from "../src/killswitch";

/**
 * T5.2 — Kill-switch. Exercised two ways: against a real temp dir (proving the
 * default `existsSync` path works end to end) and via the injectable `exists` seam
 * (proving no real files are needed). Covers all four presence combinations.
 */
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "killswitch-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const touch = (name: string): void => writeFileSync(join(dir, name), "");

describe("KillSwitch against a real temp dir", () => {
  it("reports neither paused nor stopped when no sentinels exist", () => {
    expect(new KillSwitch(dir).check()).toEqual({ paused: false, stopped: false });
  });

  it("reports paused when PAUSE is present", () => {
    touch(PAUSE_FILE);
    expect(new KillSwitch(dir).check()).toEqual({ paused: true, stopped: false });
  });

  it("reports stopped when STOP is present", () => {
    touch(STOP_FILE);
    expect(new KillSwitch(dir).check()).toEqual({ paused: false, stopped: true });
  });

  it("reports both when PAUSE and STOP are present", () => {
    touch(PAUSE_FILE);
    touch(STOP_FILE);
    expect(new KillSwitch(dir).check()).toEqual({ paused: true, stopped: true });
  });

  it("clears a signal once the sentinel is removed (state is re-read each check)", () => {
    const ks = new KillSwitch(dir);
    touch(PAUSE_FILE);
    expect(ks.check().paused).toBe(true);
    rmSync(join(dir, PAUSE_FILE));
    expect(ks.check().paused).toBe(false);
  });
});

describe("KillSwitch with an injected exists seam", () => {
  it("resolves each sentinel through the injected check, no files needed", () => {
    const present = new Set([join(dir, PAUSE_FILE)]);
    const ks = new KillSwitch(dir, { exists: (p) => present.has(p) });
    expect(ks.check()).toEqual({ paused: true, stopped: false });
  });
});

describe("sentinel filenames", () => {
  it("exports the expected constants", () => {
    expect(PAUSE_FILE).toBe("PAUSE");
    expect(STOP_FILE).toBe("STOP");
  });
});
