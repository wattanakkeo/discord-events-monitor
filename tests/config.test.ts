import { describe, it, expect } from "vitest";
import { loadConfig } from "../src/config";

/**
 * T3.1 — Config loading. Proves a valid env parses to the typed shape (with
 * defaults applied and CSV vars split) and that every required/invalid var throws
 * a clear error. We always pass an explicit env object so tests never depend on the
 * ambient process environment.
 */
const validEnv = (): NodeJS.ProcessEnv => ({
  WATCH_CHANNEL_IDS: "111, 222 ,333",
  FORWARD_URL: "https://example.test/collect",
  FORWARD_TOKEN: "secret-token",
});

describe("loadConfig", () => {
  it("parses a valid env, splitting CSV and applying defaults", () => {
    const cfg = loadConfig(validEnv());
    expect(cfg.watchChannelIds).toEqual(["111", "222", "333"]);
    expect(cfg.watchGuildIds).toEqual([]);
    expect(cfg.forwardUrl).toBe("https://example.test/collect");
    expect(cfg.forwardToken).toBe("secret-token");
    expect(cfg.dataDir).toBe("data");
    expect(cfg.profileDir).toBe("data/profile");
    expect(cfg.includeUpdates).toBe(false);
  });

  it("honors optional guild ids, dirs, and includeUpdates", () => {
    const cfg = loadConfig({
      ...validEnv(),
      WATCH_GUILD_IDS: "900,901",
      DATA_DIR: "/var/dm",
      PROFILE_DIR: "/var/dm/profile",
      INCLUDE_UPDATES: "true",
    });
    expect(cfg.watchGuildIds).toEqual(["900", "901"]);
    expect(cfg.dataDir).toBe("/var/dm");
    expect(cfg.profileDir).toBe("/var/dm/profile");
    expect(cfg.includeUpdates).toBe(true);
  });

  it("throws when WATCH_CHANNEL_IDS is missing/empty", () => {
    const env = validEnv();
    delete env.WATCH_CHANNEL_IDS;
    expect(() => loadConfig(env)).toThrow(/watchChannelIds/);
  });

  it("throws when FORWARD_URL is missing", () => {
    const env = validEnv();
    delete env.FORWARD_URL;
    expect(() => loadConfig(env)).toThrow(/forwardUrl/);
  });

  it("throws when FORWARD_URL is not a valid URL", () => {
    expect(() => loadConfig({ ...validEnv(), FORWARD_URL: "not-a-url" })).toThrow(/forwardUrl/);
  });

  it("throws when FORWARD_TOKEN is missing", () => {
    const env = validEnv();
    delete env.FORWARD_TOKEN;
    expect(() => loadConfig(env)).toThrow(/forwardToken/);
  });

  it("throws when a channel id is not a snowflake", () => {
    expect(() => loadConfig({ ...validEnv(), WATCH_CHANNEL_IDS: "abc" })).toThrow(/watchChannelIds/);
  });
});
