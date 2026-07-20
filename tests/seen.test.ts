import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it, expect } from "vitest";
import { SeenStore } from "../src/store/seen";

/**
 * T3.3 — Durable dedup. Exercises dedup within one instance and persistence across
 * a fresh instance pointed at the same dir (the restart case). Each test gets its
 * own temp dir under the OS tmpdir, removed afterwards so nothing leaks.
 */
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "seen-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("SeenStore", () => {
  it("dedups within a single instance", () => {
    const store = new SeenStore(dir);
    expect(store.has("1")).toBe(false);
    expect(store.add("1")).toBe(true); // newly added
    expect(store.add("1")).toBe(false); // idempotent
    expect(store.has("1")).toBe(true);
    expect(store.size).toBe(1);
  });

  it("creates the data dir and its seen.log lazily", () => {
    const nested = join(dir, "deep", "state");
    const store = new SeenStore(nested);
    store.add("42");
    expect(existsSync(join(nested, "seen.log"))).toBe(true);
  });

  it("persists across a fresh instance (restart)", () => {
    const first = new SeenStore(dir);
    first.add("100");
    first.add("200");

    const second = new SeenStore(dir);
    expect(second.has("100")).toBe(true);
    expect(second.has("200")).toBe(true);
    expect(second.has("300")).toBe(false);
    expect(second.size).toBe(2);
    // Re-adding a persisted id is a no-op.
    expect(second.add("100")).toBe(false);
  });
});
