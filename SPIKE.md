# SPIKE — M0: gateway tap viability & frame decode

Status: **T0.1 harness ready (awaiting one logged-in run) · T0.2 + T0.3 done (decoder built + self-test PASS)**
Owner: 🔴 Fable (T0.1, ban-risk) · 🔵 Opus (T0.2/T0.3, decode)

## Purpose

Prove the lowest-risk capture method works before we build on it:

1. **(T0.1, ban-risk)** We can read the Discord gateway stream by *passively observing* the WebSocket the real web client already opens — **without opening a second connection** or sending anything to Discord.
2. **(T0.1)** Record what the client negotiated: `encoding` (json/etf) and `compress` (zlib-stream/zstd-stream/none) — this decides the decoder.
3. **(T0.2) ✅** Confirm we can decompress + parse the captured frames in Node.
4. **(T0.3) ✅** Decide the decode approach and whether built-in `node:zlib` suffices (no third-party dep).

## How to run

Requires a **throwaway** Discord account. One-time browser download for chromium.

```bash
cd discord-monitor
npm install
npx playwright install chromium
npm run spike
```

A headed Chrome window opens. If logged out, log into the throwaway account in that
window; the spike waits up to 5 min for the gateway to connect, then captures ~30
received frames and writes `data/spike/gateway-frames.json`. Read the printed
`T0.1 RESULT` block and fill the Results section below.

Then decode the capture:

```bash
npm run spike:decode
```

With no fixture yet it runs a **self-test** (synthesizes Discord-format zlib-stream
frames and round-trips them through the decoder). Once `data/spike/gateway-frames.json`
exists it decodes the real capture and prints an op/type breakdown.

## Safety properties (why this is the low-risk path)

Verifiable by reading `scripts/spike-gateway.ts` — the collector does **none** of:

- [ ] opens a WebSocket (`new WebSocket`) → we never connect; we only observe the client's socket
- [ ] sends a frame (`ws.send`) → we never transmit to Discord
- [ ] calls Discord REST / uses the account token → nothing authenticated leaves us
- [ ] stores `framesent` payloads → the client's IDENTIFY frame carries the token; we only **count** sent frames

`framereceived` bytes may contain account metadata (READY lists guilds/user), so the
fixture lives under `data/` (gitignored). Throwaway account only.

## Results — fill after the run

| Field | Value |
|---|---|
| gateway URL | _TBD_ |
| `v` | _TBD_ |
| `encoding` | _TBD (json expected for the web client)_ |
| `compress` | _TBD (zlib-stream or zstd-stream expected)_ |
| frames received | _TBD_ |
| frames sent (count only) | _TBD_ |
| other (non-gateway) sockets | _TBD_ |
| second connection opened by us | **none** (by construction) |

## Decode decision (T0.3) — DECIDED

**Built-in `node:zlib` suffices for both likely transports. No third-party dependency.**

- **`compress=zlib-stream`** → `ZlibStreamDecoder` (`src/gateway/decode.ts`): one shared
  inflate context for the connection, accumulate frames until the `00 00 FF FF`
  sync-flush marker, then inflate + `JSON.parse`. **Proven** — `npm run spike:decode`
  round-trips synthetic Discord-format frames (HELLO / READY / MESSAGE_CREATE / heartbeat-ACK)
  and extracts `channel_id`/`content`/`attachments`.
- **`compress=zstd-stream`** → `ZstdStreamDecoder` on built-in Node zstd (≥ 22.15; this repo 22.20).
  **Implemented + unit-tested** (round-trips synthetic zstd-stream frames via `ZSTD_e_flush`, which
  probing confirmed = 1). zstd has no `00 00 FF FF` marker, so it flushes per frame; confirmation
  against Discord's real zstd-stream framing is pending a capture that negotiates it.
- **`encoding=etf`** (uncommon for the web client) → materially harder; the decoder
  short-circuits with a warning so we catch it immediately and revisit.

## Verdict

- **Decoder for T2.1: `ZlibStreamDecoder` on built-in `node:zlib`** — validated by self-test; zstd fallback ready if negotiated. No dependency added.
- **Tap-only viable & read-only:** design + code confirm it (passive observer, zero send/connect/REST). Final *runtime* confirmation is the one pending piece — the logged-in `npm run spike` run, which also fills the Results table above and lets `spike:decode` prove the real capture.
