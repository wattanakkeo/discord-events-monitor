# discord-monitor

Passive, read-only multi-channel Discord **collector**: observes the gateway
WebSocket the real web client already opens, and forwards each new message to
your own server (which reposts via an official Discord bot).

**Lowest-risk by design** — tap the existing connection, never open a second one,
never send anything to Discord. Use a throwaway account. See `SPIKE.md` for the
account-safety properties.

Status: **M2 (decode) built** — persistent headed session + passive read-only gateway
tap (`src/gateway/tap.ts`), a streaming `zlib-stream` decoder (`src/gateway/decode.ts`),
and `{op,t,d}` event parsing that normalizes `MESSAGE_CREATE` into the forward payload
shape (`src/gateway/events.ts`) — all unit-tested (30 tests, typecheck + lint clean). The
M0 decode spike still awaits its one logged-in capture run. See the implementation plan
for milestones M0–M5 and the Fable/Opus model routing.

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
