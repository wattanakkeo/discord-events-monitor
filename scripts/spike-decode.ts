/**
 * M0 · T0.2 / T0.3 — Decode the gateway frames captured by the T0.1 spike.
 *
 * If a real capture exists (`data/spike/gateway-frames.json`, produced by
 * `npm run spike`), this decompresses + JSON-parses it according to the
 * negotiated `compress`/`encoding` and prints an op/type breakdown — proving we
 * can recover gateway messages (incl. MESSAGE_CREATE) from the tapped stream.
 *
 * If no real capture exists yet, it runs a SELF-TEST: it synthesizes frames in
 * Discord's exact `zlib-stream` wire format (shared zlib context + per-message
 * Z_SYNC_FLUSH `00 00 FF FF` markers) and round-trips them through the decoder,
 * so the decode path is validated before the logged-in run happens.
 *
 * Pure Node (node:zlib) — no browser, no network, no third-party dependency.
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import * as zlib from "node:zlib";
import { ZlibStreamDecoder, createDecoder, type StreamDecoder } from "../src/gateway/decode";

const FIXTURE = resolve("data/spike/gateway-frames.json");

interface Fixture {
  gatewayUrl: string;
  params: { v: string | null; encoding: string | null; compress: string | null };
  frames: { i: number; len: number; b64: string }[];
}

interface GatewayPayload {
  op: number;
  t: string | null;
  s: number | null;
  d?: unknown;
}

interface MessageCreate {
  channel_id?: string;
  content?: string;
  attachments?: unknown[];
}

type ZstdSync = {
  zstdCompressSync: (b: Buffer) => Buffer;
  zstdDecompressSync: (b: Buffer) => Buffer;
};

/** Built-in zstd (Node >= 22.15), feature-detected so this runs on any supported Node. */
function getZstd(): ZstdSync | null {
  const z = zlib as unknown as Partial<ZstdSync>;
  return typeof z.zstdCompressSync === "function" && typeof z.zstdDecompressSync === "function"
    ? { zstdCompressSync: z.zstdCompressSync, zstdDecompressSync: z.zstdDecompressSync }
    : null;
}

async function drain(dec: StreamDecoder, frames: Buffer[]): Promise<string[]> {
  const out: string[] = [];
  for (const f of frames) {
    const msg = await dec.push(f);
    if (msg !== null) out.push(msg);
  }
  dec.close();
  return out;
}

/** Encode messages as Discord would with `zlib-stream`: shared context, sync-flush per message. */
function encodeZlibStream(messages: string[]): Promise<Buffer[]> {
  return new Promise((resolveAll, reject) => {
    const deflate = zlib.createDeflate();
    const out: Buffer[] = [];
    const frames: Buffer[] = [];
    deflate.on("data", (c: Buffer) => out.push(c));
    deflate.on("error", reject);
    let i = 0;
    const next = (): void => {
      if (i >= messages.length) {
        deflate.close();
        resolveAll(frames);
        return;
      }
      const m = messages[i++] ?? "";
      deflate.write(Buffer.from(m, "utf8"), (err) => {
        if (err) {
          reject(err);
          return;
        }
        deflate.flush(zlib.constants.Z_SYNC_FLUSH, () => {
          frames.push(Buffer.concat(out));
          out.length = 0;
          next();
        });
      });
    };
    next();
  });
}

function summarize(messages: string[]): void {
  const byType = new Map<string, number>();
  let firstMessageCreate: MessageCreate | null = null;
  for (const raw of messages) {
    let obj: GatewayPayload;
    try {
      obj = JSON.parse(raw) as GatewayPayload;
    } catch {
      byType.set("<parse-error>", (byType.get("<parse-error>") ?? 0) + 1);
      continue;
    }
    const key = obj.op === 0 ? `DISPATCH ${obj.t}` : `op ${obj.op}`;
    byType.set(key, (byType.get(key) ?? 0) + 1);
    if (obj.op === 0 && obj.t === "MESSAGE_CREATE" && !firstMessageCreate) {
      firstMessageCreate = obj.d as MessageCreate;
    }
  }
  console.log(`decoded ${messages.length} message(s):`);
  for (const [k, n] of [...byType.entries()].sort()) {
    console.log(`  ${String(n).padStart(3)}  ${k}`);
  }
  if (firstMessageCreate) {
    console.log(
      `first MESSAGE_CREATE → channel=${firstMessageCreate.channel_id} ` +
        `content=${JSON.stringify((firstMessageCreate.content ?? "").slice(0, 60))} ` +
        `attachments=${firstMessageCreate.attachments?.length ?? 0}`,
    );
  }
}

function reportZstd(): void {
  const zstd = getZstd();
  if (!zstd) {
    console.log("\nzstd (built-in): NOT available — would need Node >= 22.15.");
    return;
  }
  const sample = Buffer.from(JSON.stringify({ op: 0, t: "MESSAGE_CREATE", d: { content: "zstd ok" } }), "utf8");
  const round = zstd.zstdDecompressSync(zstd.zstdCompressSync(sample)).toString("utf8");
  console.log(
    `\nzstd (built-in): available — basic round-trip ${round === sample.toString("utf8") ? "OK" : "MISMATCH"} ` +
      "(no third-party dep needed if Discord negotiated zstd-stream).",
  );
  console.log("Note: ZstdStreamDecoder (T2.1) is implemented + unit-tested; real Discord zstd-stream framing confirmed when a zstd capture lands.");
}

async function selfTest(): Promise<boolean> {
  console.log("No real fixture found — running decoder self-test against synthetic zlib-stream frames.\n");
  const messages = [
    JSON.stringify({ op: 10, t: null, s: null, d: { heartbeat_interval: 41250 } }),
    JSON.stringify({ op: 0, t: "READY", s: 1, d: { v: 9, user: { id: "1" }, guilds: [] } }),
    JSON.stringify({
      op: 0,
      t: "MESSAGE_CREATE",
      s: 2,
      d: {
        id: "123",
        channel_id: "456",
        content: "hello world",
        attachments: [{ url: "https://cdn.discordapp.com/a/x.png", filename: "x.png" }],
      },
    }),
    JSON.stringify({ op: 11, t: null, s: null, d: null }),
  ];

  const frames = await encodeZlibStream(messages);
  console.log(`generated ${frames.length} synthetic frames (each ends with the 00 00 FF FF sync-flush marker)`);
  const decoded = await drain(new ZlibStreamDecoder(), frames);

  const norm = (s: string): string => JSON.stringify(JSON.parse(s) as unknown);
  const expected = messages.map(norm);
  const got = decoded.map(norm);
  const ok = expected.length === got.length && expected.every((e, i) => e === got[i]);

  console.log("");
  summarize(decoded);
  reportZstd();
  return ok;
}

async function main(): Promise<void> {
  if (!existsSync(FIXTURE)) {
    const ok = await selfTest();
    console.log(
      ok
        ? "\n✅ decoder self-test PASSED — zlib-stream decode works on built-in node:zlib."
        : "\n❌ decoder self-test FAILED.",
    );
    console.log("Run `npm run spike` (logged in) to capture a real fixture, then re-run `npm run spike:decode`.");
    process.exit(ok ? 0 : 1);
  }

  const fx = JSON.parse(readFileSync(FIXTURE, "utf8")) as Fixture;
  const { encoding, compress } = fx.params;
  const frames = fx.frames.map((f) => Buffer.from(f.b64, "base64"));
  console.log(`fixture: ${fx.frames.length} frames · encoding=${encoding} · compress=${compress}\n`);

  if (encoding && encoding !== "json") {
    console.log(`⚠ encoding=${encoding} (not json) — ETF decode is out of scope for this spike; revisit approach.`);
    return;
  }

  // Decode with the tested T2.1 decoder (zlib-stream / zstd-stream / passthrough).
  try {
    summarize(await drain(createDecoder(fx.params), frames));
  } catch (e) {
    console.log(`decode failed: ${String(e)}`);
    process.exitCode = 1;
  }
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
