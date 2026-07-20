import { EventEmitter } from "node:events";
import { describe, it, expect, vi } from "vitest";
import type { Page } from "playwright";
import { attachGatewayTap, isGatewayUrl, parseGatewayParams } from "../src/gateway/tap";

const GW = "wss://gateway.discord.gg/?v=9&encoding=json&compress=zlib-stream";

/**
 * Minimal stand-ins for Playwright's Page / WebSocket observation API — they
 * expose only what the tap touches (page.on/off('websocket'), ws.url(), ws.on)
 * and let the test drive received / sent / close / error events. `send` is a spy
 * that must stay UNCALLED: proof the tap can only observe, never transmit.
 */
class FakeWs extends EventEmitter {
  readonly send = vi.fn();
  constructor(private readonly _url: string) {
    super();
  }
  url(): string {
    return this._url;
  }
}

class FakePage extends EventEmitter {
  connect(ws: FakeWs): void {
    this.emit("websocket", ws);
  }
}

function setup() {
  const page = new FakePage();
  const frames: Buffer[] = [];
  let opens = 0;
  let sent = 0;
  let closes = 0;
  const tap = attachGatewayTap(page as unknown as Page, {
    onOpen: () => {
      opens += 1;
    },
    onFrame: (p) => frames.push(p),
    onFrameSent: () => {
      sent += 1;
    },
    onClose: () => {
      closes += 1;
    },
  });
  return {
    page,
    tap,
    frames,
    counts: () => ({ opens, sent, closes }),
  };
}

describe("attachGatewayTap", () => {
  it("attaches to the gateway socket and forwards received frames as Buffers", () => {
    const { page, tap, frames } = setup();
    const ws = new FakeWs(GW);
    page.connect(ws);

    expect(tap.attachCount).toBe(1);

    ws.emit("framereceived", { payload: Buffer.from([1, 2, 3]) });
    ws.emit("framereceived", { payload: "text-frame" }); // string frames normalized to Buffer

    expect(frames).toHaveLength(2);
    expect(frames[0]).toEqual(Buffer.from([1, 2, 3]));
    expect(frames[1]).toEqual(Buffer.from("text-frame", "utf8"));
    expect(ws.send).not.toHaveBeenCalled();
  });

  it("ignores non-gateway sockets (voice, remote-auth, other)", () => {
    const { page, tap, frames } = setup();
    for (const url of [
      "wss://us-east42.discord.media/?v=7", // voice
      "wss://remote-auth-gateway.discord.gg", // QR login, not the message gateway
      "wss://example.com/socket",
    ]) {
      const ws = new FakeWs(url);
      page.connect(ws);
      ws.emit("framereceived", { payload: Buffer.from([9]) });
    }
    expect(tap.attachCount).toBe(0);
    expect(frames).toHaveLength(0);
  });

  it("counts sent frames without ever reading their payload (may carry the token)", () => {
    const { page, frames, counts } = setup();
    const ws = new FakeWs(GW);
    page.connect(ws);

    // A payload getter that throws — if the tap reads it, this test fails.
    ws.emit("framesent", {
      get payload(): never {
        throw new Error("tap read a SENT frame payload");
      },
    });

    expect(counts().sent).toBe(1);
    expect(frames).toHaveLength(0);
    expect(ws.send).not.toHaveBeenCalled();
  });

  it("re-attaches to the client's new socket on rotation (never opens its own)", () => {
    const { page, tap, frames, counts } = setup();

    const first = new FakeWs(GW);
    page.connect(first);
    first.emit("framereceived", { payload: Buffer.from([1]) });
    first.emit("close");

    // Discord rotated the connection; the real client opens a fresh socket and
    // page.on('websocket') fires again — the tap wires the new one up.
    const second = new FakeWs(GW);
    page.connect(second);
    second.emit("framereceived", { payload: Buffer.from([2]) });

    expect(tap.attachCount).toBe(2);
    expect(counts().opens).toBe(2);
    expect(counts().closes).toBe(1);
    expect(frames).toEqual([Buffer.from([1]), Buffer.from([2])]);
  });

  it("stops observing after detach()", () => {
    const { page, tap, frames } = setup();
    tap.detach();
    const ws = new FakeWs(GW);
    page.connect(ws);
    ws.emit("framereceived", { payload: Buffer.from([1]) });
    expect(tap.attachCount).toBe(0);
    expect(frames).toHaveLength(0);
  });
});

describe("isGatewayUrl", () => {
  it("accepts the real gateway host over wss", () => {
    expect(isGatewayUrl(GW)).toBe(true);
    expect(isGatewayUrl("wss://gateway.discord.gg")).toBe(true);
  });

  it("rejects look-alikes, other sockets, and wrong protocols", () => {
    expect(isGatewayUrl("wss://remote-auth-gateway.discord.gg")).toBe(false);
    expect(isGatewayUrl("wss://us-east42.discord.media/?v=7")).toBe(false);
    expect(isGatewayUrl("wss://gateway.discord.gg.evil.com")).toBe(false);
    expect(isGatewayUrl("https://gateway.discord.gg")).toBe(false);
    expect(isGatewayUrl("not a url")).toBe(false);
  });
});

describe("parseGatewayParams", () => {
  it("extracts v / encoding / compress", () => {
    expect(parseGatewayParams(GW)).toEqual({
      v: "9",
      encoding: "json",
      compress: "zlib-stream",
    });
  });

  it("returns nulls when params or the URL are absent", () => {
    expect(parseGatewayParams("wss://gateway.discord.gg")).toEqual({
      v: null,
      encoding: null,
      compress: null,
    });
    expect(parseGatewayParams("garbage")).toEqual({ v: null, encoding: null, compress: null });
  });
});
