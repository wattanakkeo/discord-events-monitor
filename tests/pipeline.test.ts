import { describe, it, expect, beforeEach } from "vitest";
import { createForwardingHandlers } from "../src/pipeline";
import type { ForwardingHandlers, Dedup, MessageSink, FrameDecoder } from "../src/pipeline";
import { loadConfig } from "../src/config";
import type { Config } from "../src/config";
import type { Logger } from "../src/logger";
import type { ForwardMessage } from "../src/gateway/events";
import type { GatewayParams } from "../src/gateway/tap";

const cfg: Config = loadConfig({
  WATCH_CHANNEL_IDS: "111,222",
  FORWARD_URL: "https://example.test/hook",
  FORWARD_TOKEN: "secret",
});

const silentLogger: Logger = { debug() {}, info() {}, warn() {}, error() {} };
const ZLIB_JSON: GatewayParams = { v: "9", encoding: "json", compress: "zlib-stream" };
const ETF: GatewayParams = { v: "9", encoding: "etf", compress: "zlib-stream" };

/** The fake decoder treats a frame's bytes AS the decoded JSON string (no real zlib). */
function frame(envelope: Record<string, unknown>): Buffer {
  return Buffer.from(JSON.stringify(envelope), "utf8");
}
function messageCreate(channelId: string, id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { op: 0, t: "MESSAGE_CREATE", s: 1, d: { id, channel_id: channelId, content: "hi", ...extra } };
}

function fakeSeen(): Dedup {
  const ids = new Set<string>();
  return {
    add(id) {
      if (ids.has(id)) return false;
      ids.add(id);
      return true;
    },
  };
}

function fakeSink(): MessageSink & { calls: ForwardMessage[] } {
  const calls: ForwardMessage[] = [];
  return {
    calls,
    forward(msg) {
      calls.push(msg);
      return Promise.resolve({ ok: true });
    },
  };
}

function fakeDecoders(): { make: () => FrameDecoder; count: () => number } {
  let count = 0;
  return {
    make: () => {
      count += 1;
      return { push: (f: Buffer) => Promise.resolve(f.toString("utf8")), close() {} };
    },
    count: () => count,
  };
}

describe("createForwardingHandlers", () => {
  let sink: ReturnType<typeof fakeSink>;
  let decoders: ReturnType<typeof fakeDecoders>;
  let paused: boolean;
  let handlers: ForwardingHandlers;

  beforeEach(() => {
    sink = fakeSink();
    decoders = fakeDecoders();
    paused = false;
    handlers = createForwardingHandlers({
      cfg,
      seen: fakeSeen(),
      sink,
      logger: silentLogger,
      isPaused: () => paused,
      makeDecoder: decoders.make,
    });
    handlers.onOpen?.({ url: "wss://gateway.discord.gg/?v=9", params: ZLIB_JSON, attach: 1 });
  });

  it("forwards a MESSAGE_CREATE from a watched channel", async () => {
    handlers.onFrame(frame(messageCreate("111", "1000")));
    await handlers.whenIdle();
    expect(sink.calls).toHaveLength(1);
    expect(sink.calls[0]?.messageId).toBe("1000");
    expect(sink.calls[0]?.channelId).toBe("111");
  });

  it("drops messages from unwatched channels", async () => {
    handlers.onFrame(frame(messageCreate("999", "1001")));
    await handlers.whenIdle();
    expect(sink.calls).toHaveLength(0);
  });

  it("dedups a redelivered message id", async () => {
    handlers.onFrame(frame(messageCreate("111", "1002")));
    handlers.onFrame(frame(messageCreate("111", "1002")));
    await handlers.whenIdle();
    expect(sink.calls).toHaveLength(1);
  });

  it("drops non-message dispatches (heartbeat ack, typing, etc.)", async () => {
    handlers.onFrame(frame({ op: 11, t: null, s: null, d: null }));
    handlers.onFrame(frame({ op: 0, t: "TYPING_START", s: 2, d: { channel_id: "111" } }));
    await handlers.whenIdle();
    expect(sink.calls).toHaveLength(0);
  });

  it("does not forward while paused", async () => {
    paused = true;
    handlers.onFrame(frame(messageCreate("111", "1003")));
    await handlers.whenIdle();
    expect(sink.calls).toHaveLength(0);
  });

  it("ignores frames on a connection with an unsupported transport (etf)", async () => {
    handlers.onOpen?.({ url: "wss://gateway.discord.gg/?v=9", params: ETF, attach: 2 });
    handlers.onFrame(frame(messageCreate("111", "1004")));
    await handlers.whenIdle();
    expect(sink.calls).toHaveLength(0);
  });

  it("re-attaches with a fresh decoder on each connection and keeps forwarding", async () => {
    handlers.onFrame(frame(messageCreate("111", "1005")));
    await handlers.whenIdle();
    handlers.onClose?.();

    // Rotation: a new gateway connection → fresh decoder, still forwards.
    handlers.onOpen?.({ url: "wss://gateway.discord.gg/?v=9", params: ZLIB_JSON, attach: 2 });
    handlers.onFrame(frame(messageCreate("222", "1006")));
    await handlers.whenIdle();

    expect(sink.calls.map((m) => m.messageId)).toEqual(["1005", "1006"]);
    // 1 eager decoder + 1 per onOpen (2 onOpens) = 3 constructions.
    expect(decoders.count()).toBe(3);
  });
});
