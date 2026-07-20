/**
 * M0 · T0.1 — Confirm tap-only gateway observation is viable (ban-risk / Fable).
 *
 * Launches the persistent Discord session and PASSIVELY observes the WebSocket
 * the real web client opens (Playwright `page.on('websocket')`, a read-only CDP
 * observer). Goal: prove we can read the gateway stream WITHOUT opening our own
 * second connection, and record what the client negotiated (encoding + compress)
 * plus a small fixture of raw received frames for the decode work (T0.2 / T2.1).
 *
 * SAFETY PROPERTIES — verifiable by reading this file; none of the following exist:
 *   - no `new WebSocket(...)`             -> we never open a connection to Discord
 *   - no `ws.send(...)` / frame sending   -> we never transmit anything to Discord
 *   - no Discord REST calls, no token use -> nothing authenticated leaves us
 *   - `framesent` payloads are NEVER read -> the client's IDENTIFY frame (op 2)
 *     carries the ACCOUNT TOKEN; we only COUNT sent frames, never touch their bytes.
 *
 * `framereceived` bytes CAN contain account metadata (the READY payload lists your
 * guilds/user), so the fixture is written under data/ (gitignored). Use a THROWAWAY
 * account.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { launchSession } from "../src/browser/session";
import { isGatewayUrl, parseGatewayParams } from "../src/gateway/tap";

// Share one profile with the collector (`PROFILE_DIR`) so a login here persists for
// `npm start`; keep the legacy var as a fallback.
const PROFILE_DIR =
  process.env.PROFILE_DIR ?? process.env.DISCORD_MONITOR_PROFILE_DIR ?? resolve("data/profile");
const FIXTURE = resolve("data/spike/gateway-frames.json");
const MAX_FRAMES = 30; // enough to include READY + heartbeats + a few live events
const CAPTURE_MS = 90_000; // max capture window once the gateway is connected
const LOGIN_WAIT_MS = 300_000; // allow up to 5 min for a manual, one-time login

/** A cancelable timeout, so an early resolve never leaves a timer holding the event loop open. */
function deadline(ms: number): { hit: Promise<void>; cancel: () => void } {
  let timer: NodeJS.Timeout;
  const hit = new Promise<void>((r) => {
    timer = setTimeout(r, ms);
  });
  return { hit, cancel: () => clearTimeout(timer) };
}

async function main(): Promise<void> {
  console.log("[spike] launching persistent Discord session (headed)…");
  const context = await launchSession(PROFILE_DIR);
  const page = context.pages()[0] ?? (await context.newPage());

  const rawFrames: (string | Buffer)[] = []; // encoded to base64 at write time
  const otherSockets: string[] = [];
  let sentCount = 0;
  let gatewayUrl: string | null = null;

  // Event-driven signals: resolve the instant the gateway connects / we have
  // enough frames, rather than polling. (Executor runs synchronously, so these
  // resolvers are assigned before we await them.)
  let onGatewayConnected!: () => void;
  const gatewayConnected = new Promise<void>((r) => {
    onGatewayConnected = r;
  });
  let onCaptureFull!: () => void;
  const captureFull = new Promise<void>((r) => {
    onCaptureFull = r;
  });

  // Attach the observer BEFORE navigating so we catch the gateway socket as the
  // client opens it. This is passive — Playwright reports frames over CDP; it
  // does not create or write to any socket.
  page.on("websocket", (ws) => {
    const url = ws.url();
    if (!isGatewayUrl(url)) {
      otherSockets.push(url);
      console.log(`[spike] (other socket, ignored) ${url}`);
      return;
    }
    gatewayUrl = url;
    console.log(`[spike] gateway WebSocket opened: ${url}`);
    onGatewayConnected();

    ws.on("framereceived", (event) => {
      if (rawFrames.length >= MAX_FRAMES) return;
      rawFrames.push(event.payload); // keep the receive path lean; encode later
      if (rawFrames.length >= MAX_FRAMES) onCaptureFull();
    });

    // Count only. We deliberately never read `event.payload` here — a sent frame
    // may be the IDENTIFY op carrying the account token.
    ws.on("framesent", () => {
      sentCount++;
    });

    ws.on("close", () => console.log("[spike] gateway socket closed"));
    ws.on("socketerror", (e) => console.log(`[spike] gateway socket error: ${String(e)}`));
  });

  console.log("[spike] navigating to Discord…");
  await page.goto("https://discord.com/channels/@me", { waitUntil: "domcontentloaded" }).catch(() => {});

  if (page.url().includes("/login")) {
    console.log(
      "\n[spike] Not logged in. A Chrome window is open — log into your THROWAWAY\n" +
        "        Discord account there. Waiting up to 5 min for the gateway to connect…\n",
    );
  }

  // Wait for the client to open the gateway (covers one-time manual login).
  const login = deadline(LOGIN_WAIT_MS);
  await Promise.race([gatewayConnected, login.hit]);
  login.cancel();
  if (!gatewayUrl) {
    console.error("[spike] No gateway WebSocket observed (login not completed?). Exiting.");
    await context.close();
    process.exit(1);
  }

  console.log(
    `[spike] gateway connected; capturing up to ${MAX_FRAMES} received frames (≤ ${CAPTURE_MS / 1000}s)…`,
  );
  const capture = deadline(CAPTURE_MS);
  await Promise.race([captureFull, capture.hit]);
  capture.cancel();

  // Encode once, at write time, out of the per-frame receive path.
  const frames = rawFrames.map((payload, i) => {
    const buf = typeof payload === "string" ? Buffer.from(payload, "utf8") : payload;
    return { i, len: buf.length, b64: buf.toString("base64") };
  });

  const params = parseGatewayParams(gatewayUrl);

  mkdirSync(dirname(FIXTURE), { recursive: true });
  writeFileSync(
    FIXTURE,
    JSON.stringify(
      {
        capturedAt: new Date().toISOString(),
        gatewayUrl,
        params,
        frameCountReceived: frames.length,
        frameCountSent: sentCount,
        otherSockets,
        frames, // raw received bytes (base64) — for decode work only
      },
      null,
      2,
    ),
  );

  console.log("\n================ T0.1 RESULT ================");
  console.log(`gateway URL      : ${gatewayUrl}`);
  console.log(`  v              : ${params.v}`);
  console.log(`  encoding       : ${params.encoding}   (expect: json | etf)`);
  console.log(`  compress       : ${params.compress}   (expect: zlib-stream | zstd-stream | none)`);
  console.log(`frames received  : ${frames.length}`);
  console.log(`frames sent      : ${sentCount}  (client heartbeats/identify — payloads NOT stored)`);
  console.log(`other sockets    : ${otherSockets.length}`);
  console.log(`fixture          : ${FIXTURE}`);
  console.log("second connection: NONE opened by us — page.on('websocket') is a passive observer");
  console.log("=============================================\n");
  console.log("Next: record encoding/compress in SPIKE.md, then hand off to T0.2 (decode the fixture).");

  await context.close();
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
