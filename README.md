# discord-monitor

Passive, read-only multi-channel Discord **collector**: observes the gateway
WebSocket the real web client already opens, and forwards each new message to
your own server (which reposts via an official Discord bot).

**Lowest-risk by design** — tap the existing connection, never open a second one,
never send anything to Discord. Use a throwaway account. See `SPIKE.md` for the
account-safety properties.

**New here?** See **[QUICKSTART.md](QUICKSTART.md)** for a zero-to-running walkthrough
of both halves (collector + receiver/bot).

Status: **M5 (hardening) built — milestones M0–M5 code-complete.** The full collector
runs end to end in code: paced startup → persistent session → passive gateway tap →
zlib-stream decode → event parse → channel/guild filter → snowflake dedup → forward
to your server with retry + a durable outbox, plus graceful shutdown, structured
logging with an audit trail, and a PAUSE/STOP kill-switch. 91 unit tests, typecheck +
lint clean; a read-only guard test enforces the account-safety invariant on every run.
**M0's logged-in capture run is done** (2026-07-20: the client negotiated `json` /
`zlib-stream` and all 10 real frames decoded, including a live `MESSAGE_CREATE` — see
`SPIKE.md`), confirming tap-only observation and decode on real data. **One human-gated
item remains:** the live end-to-end run against a throwaway account + a real bot token
(see below).

## How it works

1. **Collector** (this repo) — a logged-in Playwright session opens the normal Discord
   web client and *passively taps the gateway WebSocket the client already opened*,
   decodes frames locally, filters to your watched channels, dedups, and POSTs each new
   message to your server.
2. **Receiver + repost bot** (`examples/receiver/`) — runs on your server: an HTTP
   endpoint validates the payload and an **official Discord bot** reposts it to a
   destination channel. That side uses the official bot API and carries **zero ban risk**.

## Setup

```bash
npm install
npx playwright install chromium
cp .env.example .env   # then fill in the values below
```

## Run the collector

Configure via `.env` (or the environment):

| Var | Required | Meaning |
|---|---|---|
| `WATCH_CHANNEL_IDS` | yes | CSV of channel snowflakes to forward from |
| `FORWARD_URL` | yes | your server's endpoint (the receiver) |
| `FORWARD_TOKEN` | yes | bearer token the receiver checks |
| `WATCH_GUILD_IDS` | no | CSV guild allow-list (empty = any guild, incl. DMs) |
| `DATA_DIR` | no | on-disk state (default `data`) — profile, `seen.log`, `outbox.jsonl`, `audit.jsonl` |
| `PROFILE_DIR` | no | persistent browser profile (default `data/profile`) |
| `INCLUDE_UPDATES` | no | also forward edits (`MESSAGE_UPDATE`); default `false` |

```bash
npm start   # launches headed Chrome; on first run, log into your THROWAWAY account
```

On the first launch a Chrome window opens; log into your throwaway account there. The
login (and 2FA) persist in `PROFILE_DIR`, so later runs start already logged in. Once the
client connects, the collector observes and forwards automatically. If your server is
down, messages buffer to `data/outbox.jsonl` and drain on the next successful run.

### Operator controls (kill-switch)

Drop a sentinel file in the working directory:

- `touch PAUSE` — stop forwarding (keeps observing); `rm PAUSE` to resume.
- `touch STOP` — shut down gracefully. `Ctrl-C` (SIGINT/SIGTERM) does the same.

## Account safety — read this

The whole design keeps the watched account on the lowest-risk side of Discord's ToS.
Operate it accordingly:

- **Throwaway / secondary account only.** Received frames (e.g. READY) can contain
  account metadata, so `data/` is gitignored — never commit it.
- **One persistent, human-paced session.** Startup waits a randomized moment before
  navigating, and restarts are jittered/escalated so the cadence never looks like a bot.
  Don't run many sessions or churn the process in a tight loop.
- **Read-only, verified.** The collector's *entire* interaction with Discord is (a)
  `page.goto` to the normal web client and (b) passively reading `framereceived` on the
  client's own socket. The M5 account-safety audit (T5.4) confirmed the collector never
  opens a second WebSocket, never sends a frame, never calls Discord's REST or uses the
  account token against Discord, never touches the Discord DOM (no clicks/typing/
  reactions/read-receipts), and never reads the client's **sent** (token-bearing) frames.
  `tests/read-only.test.ts` re-checks a subset of this on every test run.
- **Audit trail.** `data/audit.jsonl` durably records what the collector observed and
  forwarded — evidence of read-only behavior if the account is ever questioned.

## The receiver + repost bot

See `examples/receiver/README.md` to run the reference server side: set a `RECEIVER_TOKEN`
(matching `FORWARD_TOKEN`), an official `BOT_TOKEN`, and a `DEST_CHANNEL_ID`, then
`npm start` there. The bot re-uploads image bytes because Discord CDN URLs expire.

## Live end-to-end test (human-gated)

With the collector running (throwaway account) and the receiver running (official bot):
post a text message and an image in a **watched** channel and confirm both are reposted
to the destination channel within ~1s; post in a **non-watched** channel and confirm it
is **not** forwarded. Kill the receiver mid-run to confirm messages land in
`data/outbox.jsonl` and drain when it restarts.

## M0 decode spike

```bash
npm run spike          # opens Chrome; log into your throwaway account when prompted
npm run spike:decode   # decode the captured frames (self-tests the decoder if no capture yet)
```

Then read the `T0.1 RESULT` block and record `encoding`/`compress` in `SPIKE.md`. The
decoder is validated against synthetic `zlib-stream` frames — `npm run spike:decode`
passes with no login.

## Development

```bash
npm run typecheck   # tsc --noEmit
npm run lint        # eslint
npm test            # vitest (91 tests)
```
