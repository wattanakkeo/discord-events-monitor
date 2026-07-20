# discord-monitor

Passive, read-only multi-channel Discord **collector**: observes the gateway
WebSocket the real web client already opens, and forwards each new message to
your own server (which reposts via an official Discord bot).

**Lowest-risk by design** — tap the existing connection, never open a second one,
never send anything to Discord. Use a throwaway account. See `SPIKE.md` for the
account-safety properties.

Status: **M4 (reference receiver + bot) built** — the collector pipeline (M0–M3: tap →
decode → parse → filter → dedup → forward with retry/outbox, plus human-paced startup) is
complete and unit-tested (65 tests, typecheck + lint clean), and `examples/receiver/` now
holds a standalone reference **receiver + official-bot reposter** (discord.js, isolated
from the collector, 9 `node:test` cases). Still pending: the M0 logged-in capture run,
wiring the collector into a runnable entrypoint + hardening (M5), and the live end-to-end
run (needs a throwaway account + a real bot token). See the implementation plan for
milestones M0–M5 and the Fable/Opus model routing.

## Quick start (M0 spike)

```bash
npm install
npx playwright install chromium
npm run spike          # opens Chrome; log into your throwaway account when prompted
npm run spike:decode   # decode the captured frames (self-tests the decoder if no capture yet)
```

Then read the `T0.1 RESULT` block and record `encoding`/`compress` in `SPIKE.md`.
The decoder (`src/gateway/decode.ts`) is already validated against synthetic
Discord-format `zlib-stream` frames — `npm run spike:decode` passes with no login.
