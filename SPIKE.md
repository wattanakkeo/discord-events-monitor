# SPIKE — M0: gateway tap viability & frame decode

Status: **DONE (2026-07-20 logged-in run) — tap-only viable & read-only confirmed; real `json`/`zlib-stream` frames decode.** T0.1 + T0.2 + T0.3 all validated against a live capture.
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

## Results (2026-07-20 logged-in run)

| Field | Value |
|---|---|
| gateway URL | `wss://gateway.discord.gg/?encoding=json&v=9&compress=zlib-stream` |
| `v` | `9` |
| `encoding` | **json** (as expected for the web client) |
| `compress` | **zlib-stream** (the transport `ZlibStreamDecoder` was built for) |
| frames received | 10 — READY, READY_SUPPLEMENTAL, SESSIONS_REPLACE, **MESSAGE_CREATE**, MESSAGE_UPDATE, MESSAGE_REACTION_ADD, HELLO (op 10), 3× heartbeat-ACK (op 11) |
| frames sent (count only) | 7 — payloads **never read** (IDENTIFY carries the token) |
| other (non-gateway) sockets | 11 — local RPC (`ws://127.0.0.1:6463–6472`) + `remote-auth-gateway.discord.gg`, all ignored |
| second connection opened by us | **none** (by construction) |

`npm run spike:decode` decoded all 10 real frames to valid JSON and extracted the
`MESSAGE_CREATE` (channel `1287945588851343380`) — the full zlib-stream → JSON →
envelope path works on live bytes with no code changes.

## Decode decision (T0.3) — DECIDED

**Built-in `node:zlib` suffices for both likely transports. No third-party dependency.**

- **`compress=zlib-stream`** → `ZlibStreamDecoder` (`src/gateway/decode.ts`): one shared
  inflate context for the connection, accumulate frames until the `00 00 FF FF`
  sync-flush marker, then inflate + `JSON.parse`. **Proven on REAL frames** — the
  2026-07-20 capture negotiated exactly this transport, and `npm run spike:decode`
  decoded all 10 live frames (incl. a real MESSAGE_CREATE); also round-trips synthetic
  Discord-format frames. **This is the transport in use — no zstd/ETF path is needed.**
- **`compress=zstd-stream`** → `ZstdStreamDecoder` on built-in Node zstd (≥ 22.15; this repo 22.20).
  **Implemented + unit-tested** (round-trips synthetic zstd-stream frames via `ZSTD_e_flush`, which
  probing confirmed = 1). zstd has no `00 00 FF FF` marker, so it flushes per frame; confirmation
  against Discord's real zstd-stream framing is pending a capture that negotiates it.
- **`encoding=etf`** (uncommon for the web client) → materially harder; the decoder
  short-circuits with a warning so we catch it immediately and revisit.

## Verdict

- **Decoder for the collector: `ZlibStreamDecoder` on built-in `node:zlib`** — now validated against a real capture (json/zlib-stream); zstd fallback implemented but unexercised (not negotiated). No dependency added.
- **Tap-only viable & read-only — CONFIRMED at runtime:** the 2026-07-20 logged-in run observed the client's `gateway.discord.gg` socket passively, opened no second connection, counted 7 sent frames without reading them, and ignored 11 unrelated sockets (local RPC + remote-auth). The last pending piece of M0 is now closed.
