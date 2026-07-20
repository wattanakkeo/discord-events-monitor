import * as zlib from "node:zlib";
import type { GatewayParams } from "./tap";

/**
 * M2 · T2.1 — Streaming decoders for the tapped gateway frames.
 *
 * The transport compression is chosen per-connection by the client and read off
 * the gateway URL (`GatewayParams.compress`). Both `zlib-stream` and `zstd-stream`
 * are STATEFUL streams shared across the whole connection, so a decoder instance
 * belongs to one connection: on socket rotation (M1's tap fires `onOpen` again)
 * the caller must `reset()` before feeding frames from the new socket.
 *
 * Built entirely on `node:zlib` (zlib + built-in zstd, Node ≥ 22.15) — no
 * third-party dependency. Validated by tests/decode.test.ts.
 */
export interface StreamDecoder {
  /** Feed one raw frame; resolves to a complete JSON string, or null if more frames are needed. */
  push(frame: Buffer): Promise<string | null>;
  /** Reset streaming state for a NEW connection (the client rotated the socket). */
  reset(): void;
  /** Release native resources. */
  close(): void;
}

// --- zlib-stream -----------------------------------------------------------

const ZLIB_SYNC_FLUSH_SUFFIX = Buffer.from([0x00, 0x00, 0xff, 0xff]);

/**
 * Discord compresses the whole connection through ONE shared zlib context and
 * ends each message with a Z_SYNC_FLUSH, appending `00 00 FF FF`. Accumulate raw
 * frames until that marker, then inflate through the shared context.
 */
export class ZlibStreamDecoder implements StreamDecoder {
  private inflate!: zlib.Inflate;
  private out: Buffer[] = [];
  private pending: Buffer[] = [];
  private pendingLen = 0;
  // Serialize push() calls so frames inflate strictly in arrival order even if
  // the caller (the tap's onFrame handler) does not await between frames.
  private tail: Promise<unknown> = Promise.resolve();

  constructor() {
    this.init();
  }

  private init(): void {
    this.inflate = zlib.createInflate();
    this.inflate.on("data", (chunk: Buffer) => this.out.push(chunk));
    this.out = [];
    this.pending = [];
    this.pendingLen = 0;
  }

  push(frame: Buffer): Promise<string | null> {
    const run = this.tail.then(() => this.pushOne(frame));
    this.tail = run.catch(() => undefined);
    return run;
  }

  private pushOne(frame: Buffer): Promise<string | null> {
    this.pending.push(frame);
    this.pendingLen += frame.length;

    const endsWithMarker =
      frame.length >= 4 && frame.subarray(frame.length - 4).equals(ZLIB_SYNC_FLUSH_SUFFIX);
    if (!endsWithMarker) return Promise.resolve(null);

    const data = Buffer.concat(this.pending, this.pendingLen);
    this.pending = [];
    this.pendingLen = 0;

    return new Promise<string>((resolve, reject) => {
      this.inflate.write(data, (err) => {
        if (err) {
          reject(err);
          return;
        }
        this.inflate.flush(zlib.constants.Z_SYNC_FLUSH, () => {
          const msg = Buffer.concat(this.out).toString("utf8");
          this.out = [];
          resolve(msg);
        });
      });
    });
  }

  reset(): void {
    this.tail = Promise.resolve();
    this.close();
    this.init();
  }

  close(): void {
    try {
      this.inflate.close();
    } catch {
      /* already closed */
    }
  }
}

// --- zstd-stream -----------------------------------------------------------

// zstd support (createZstdDecompress / ZSTD_e_flush) landed in Node 22.15 but may
// be absent from older @types, so reach it through typed shims + feature detection.
interface ZstdStream {
  write(chunk: Buffer, cb: (err?: Error | null) => void): void;
  flush(kind: number, cb: () => void): void;
  on(event: "data", cb: (chunk: Buffer) => void): void;
  close(): void;
}
const ZSTD_E_FLUSH = (zlib.constants as unknown as Record<string, number>).ZSTD_e_flush ?? 1;

function createZstdDecompressStream(): ZstdStream | null {
  const z = zlib as unknown as { createZstdDecompress?: () => ZstdStream };
  return typeof z.createZstdDecompress === "function" ? z.createZstdDecompress() : null;
}

export function isZstdAvailable(): boolean {
  return typeof (zlib as unknown as { createZstdDecompress?: unknown }).createZstdDecompress === "function";
}

/**
 * `compress=zstd-stream`. zstd has no `00 00 FF FF` marker; Discord flushes the
 * stream per message, so we flush after each frame and emit whatever the
 * decompressor produced (null while a message is still incomplete). Verified
 * against Node's streaming zstd (ZSTD_e_flush) round-trip.
 */
export class ZstdStreamDecoder implements StreamDecoder {
  private stream!: ZstdStream;
  private out: Buffer[] = [];
  private tail: Promise<unknown> = Promise.resolve();

  constructor() {
    this.init();
  }

  private init(): void {
    const s = createZstdDecompressStream();
    if (!s) throw new Error("zstd streaming unavailable — needs Node >= 22.15");
    this.stream = s;
    this.stream.on("data", (chunk: Buffer) => this.out.push(chunk));
    this.out = [];
  }

  push(frame: Buffer): Promise<string | null> {
    const run = this.tail.then(() => this.pushOne(frame));
    this.tail = run.catch(() => undefined);
    return run;
  }

  private pushOne(frame: Buffer): Promise<string | null> {
    return new Promise<string | null>((resolve, reject) => {
      this.stream.write(frame, (err) => {
        if (err) {
          reject(err);
          return;
        }
        this.stream.flush(ZSTD_E_FLUSH, () => {
          if (this.out.length === 0) {
            resolve(null);
            return;
          }
          const msg = Buffer.concat(this.out).toString("utf8");
          this.out = [];
          resolve(msg);
        });
      });
    });
  }

  reset(): void {
    this.tail = Promise.resolve();
    this.close();
    this.init();
  }

  close(): void {
    try {
      this.stream.close();
    } catch {
      /* already closed */
    }
  }
}

// --- no compression --------------------------------------------------------

/** `compress` absent: each frame is already one complete JSON text message. */
export class PassthroughDecoder implements StreamDecoder {
  push(frame: Buffer): Promise<string | null> {
    const text = frame.toString("utf8");
    return Promise.resolve(text.length ? text : null);
  }
  reset(): void {
    /* stateless */
  }
  close(): void {
    /* stateless */
  }
}

// --- factory ---------------------------------------------------------------

/** Pick the decoder for what the client negotiated. Throws on unsupported combinations. */
export function createDecoder(params: GatewayParams): StreamDecoder {
  if (params.encoding && params.encoding !== "json") {
    throw new Error(
      `unsupported gateway encoding "${params.encoding}" — only json is supported (etf is out of scope)`,
    );
  }
  if (params.compress === "zlib-stream") return new ZlibStreamDecoder();
  if (params.compress === "zstd-stream") return new ZstdStreamDecoder();
  if (!params.compress || params.compress === "none") return new PassthroughDecoder();
  throw new Error(`unsupported gateway compress "${params.compress}"`);
}
