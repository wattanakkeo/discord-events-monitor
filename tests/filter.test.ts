import { describe, it, expect } from "vitest";
import { shouldForward } from "../src/filter";
import { loadConfig } from "../src/config";
import type { ForwardMessage } from "../src/gateway/events";

/**
 * T3.2 — The forward gate. Channel membership is the primary rule; the guild
 * allow-list only tightens it when non-empty. Config is built through loadConfig so
 * the predicate is tested against the real parsed shape.
 */
const cfg = (env: Partial<NodeJS.ProcessEnv>) =>
  loadConfig({
    WATCH_CHANNEL_IDS: "111,222",
    FORWARD_URL: "https://example.test/collect",
    FORWARD_TOKEN: "t",
    ...env,
  });

const msg = (over: Partial<ForwardMessage> = {}): ForwardMessage => ({
  messageId: "m1",
  channelId: "111",
  guildId: "900",
  author: { id: "1", username: "u", displayName: null },
  content: "hi",
  timestamp: null,
  attachments: [],
  embeds: [],
  kind: "create",
  ...over,
});

describe("shouldForward", () => {
  it("passes a message in a watched channel", () => {
    expect(shouldForward(msg({ channelId: "222" }), cfg({}))).toBe(true);
  });

  it("rejects a message in an unwatched channel", () => {
    expect(shouldForward(msg({ channelId: "999" }), cfg({}))).toBe(false);
  });

  it("ignores guild when no guild allow-list is set", () => {
    expect(shouldForward(msg({ guildId: "abc-any" }), cfg({}))).toBe(true);
    expect(shouldForward(msg({ guildId: null }), cfg({}))).toBe(true);
  });

  it("requires a watched guild when the allow-list is set", () => {
    const c = cfg({ WATCH_GUILD_IDS: "900,901" });
    expect(shouldForward(msg({ guildId: "900" }), c)).toBe(true);
    expect(shouldForward(msg({ guildId: "902" }), c)).toBe(false);
  });

  it("rejects a DM (null guild) when a guild allow-list is set", () => {
    const c = cfg({ WATCH_GUILD_IDS: "900" });
    expect(shouldForward(msg({ guildId: null }), c)).toBe(false);
  });

  it("rejects when both channel and guild mismatch", () => {
    const c = cfg({ WATCH_GUILD_IDS: "900" });
    expect(shouldForward(msg({ channelId: "999", guildId: "902" }), c)).toBe(false);
  });
});
