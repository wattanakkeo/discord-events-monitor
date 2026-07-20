import { describe, it, expect } from "vitest";
import * as zlib from "node:zlib";
import {
  ZlibStreamDecoder,
  ZstdStreamDecoder,
  PassthroughDecoder,
  createDecoder,
  isZstdAvailable,
  type StreamDecoder,
} from "../src/gateway/decode";

const norm = (s: string): string => JSON.stringify(JSON.parse(s) as unknown);
const ZSTD_E_FLUSH = (zlib.constants as unknown as Record<string, number>).ZSTD_e_flush ?? 1;

/** Encode messages as Discord's `zlib-stream`: shared deflate context, Z_SYNC_FLUSH per message. */
function encodeZlibStream(messages: string[]): Promise<Buffer[]> {
  return encodeStreamed(zlib.createDeflate(), zlib.constants.Z_SYNC_FLUSH, messages);
}

/** Encode messages as `zstd-stream`: shared zstd context, flush per message. */
function encodeZstdStream(messages: string[]): Promise<Buffer[]> {
  const z = zlib as unknown as { createZstdCompress: () => zlib.Deflate };
  return encodeStreamed(z.createZstdCompress(), ZSTD_E_FLUSH, messages);
}

function encodeStreamed(
  comp: { write(b: Buffer, cb: (e?: Error | null) => void): void; flush(k: number, cb: () => void): void; on(e: "data", cb: (c: Buffer) => void): void; close(): void },
  flushKind: number,
  messages: string[],
): Promise<Buffer[]> {
  return new Promise((resolve, reject) => {
    const out: Buffer[] = [];
    const frames: Buffer[] = [];
    comp.on("data", (c: Buffer) => out.push(c));
    let i = 0;
    const next = (): void => {
      if (i >= messages.length) {
        comp.close();
        resolve(frames);
        return;
      }
      const m = messages[i++] ?? "";
      comp.write(Buffer.from(m, "utf8"), (err) => {
        if (err) {
          reject(err);
          return;
        }
        comp.flush(flushKind, () => {
          frames.push(Buffer.concat(out));
          out.length = 0;
          next();
        });
      });
    };
    next();
  });
}

async function drain(dec: StreamDecoder, frames: Buffer[]): Promise<string[]> {
  const out: string[] = [];
  for (const f of frames) {
    const m = await dec.push(f);
    if (m !== null) out.push(m);
  }
  return out;
}

describe("ZlibStreamDecoder", () => {
  const messages = [
    JSON.stringify({ op: 10, d: { heartbeat_interval: 41250 } }),
    JSON.stringify({ op: 0, t: "MESSAGE_CREATE", s: 1, d: { id: "1", channel_id: "2", content: "hi" } }),
    JSON.stringify({ op: 11 }),
  ];

  it("round-trips a shared-context stream", async () => {
    const dec = new ZlibStreamDecoder();
    const got = await drain(dec, await encodeZlibStream(messages));
    dec.close();
    expect(got.map(norm)).toEqual(messages.map(norm));
  });

  it("returns null until a message that spans multiple frames completes", async () => {
    const frames = await encodeZlibStream([JSON.stringify({ op: 11, hello: "world" })]);
    const frame = frames[0];
    if (!frame) throw new Error("expected one frame");
    const mid = Math.floor(frame.length / 2); // split before the trailing 00 00 FF FF marker
    const dec = new ZlibStreamDecoder();
    expect(await dec.push(frame.subarray(0, mid))).toBeNull();
    const msg = await dec.push(frame.subarray(mid));
    dec.close();
    expect(msg && norm(msg)).toBe(norm(JSON.stringify({ op: 11, hello: "world" })));
  });

  it("reset() starts a fresh context for a rotated socket", async () => {
    const dec = new ZlibStreamDecoder();
    expect((await drain(dec, await encodeZlibStream([JSON.stringify({ a: 1 })]))).map(norm)).toEqual([
      norm(JSON.stringify({ a: 1 })),
    ]);
    dec.reset();
    // Frames from an independent stream would corrupt a non-reset context.
    expect((await drain(dec, await encodeZlibStream([JSON.stringify({ b: 2 })]))).map(norm)).toEqual([
      norm(JSON.stringify({ b: 2 })),
    ]);
    dec.close();
  });
});

describe("ZstdStreamDecoder", () => {
  it.skipIf(!isZstdAvailable())("round-trips a shared-context zstd stream", async () => {
    const messages = [
      JSON.stringify({ op: 10 }),
      JSON.stringify({ op: 0, t: "MESSAGE_CREATE", d: { id: "9", channel_id: "8" } }),
    ];
    const dec = new ZstdStreamDecoder();
    const got = await drain(dec, await encodeZstdStream(messages));
    dec.close();
    expect(got.map(norm)).toEqual(messages.map(norm));
  });
});

describe("PassthroughDecoder", () => {
  it("returns each frame's text as a message", async () => {
    const dec = new PassthroughDecoder();
    const msg = await dec.push(Buffer.from('{"op":0,"t":"READY"}', "utf8"));
    expect(msg).toBe('{"op":0,"t":"READY"}');
    expect(await dec.push(Buffer.alloc(0))).toBeNull();
  });
});

describe("createDecoder", () => {
  it("selects by compress", () => {
    expect(createDecoder({ v: "9", encoding: "json", compress: "zlib-stream" })).toBeInstanceOf(ZlibStreamDecoder);
    expect(createDecoder({ v: "9", encoding: "json", compress: null })).toBeInstanceOf(PassthroughDecoder);
    if (isZstdAvailable()) {
      expect(createDecoder({ v: "9", encoding: "json", compress: "zstd-stream" })).toBeInstanceOf(ZstdStreamDecoder);
    }
  });

  it("rejects non-json encoding and unknown compression", () => {
    expect(() => createDecoder({ v: "9", encoding: "etf", compress: "zlib-stream" })).toThrow(/etf/);
    expect(() => createDecoder({ v: "9", encoding: "json", compress: "brotli" })).toThrow(/compress/);
  });
});
