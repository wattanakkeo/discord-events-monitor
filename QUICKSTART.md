# Quick start

Get `discord-monitor` running end to end: a passive **collector** taps your Discord
account's gateway and forwards new messages to a **receiver** on your server, which
reposts them to a channel via an **official bot**.

```
Discord (watched channel)
   │  gateway (passive tap, read-only)
   ▼
collector  ──POST {message}──►  receiver + bot  ──►  Discord (destination channel)
 (your account, ban-prone)        (your server, zero ban risk)
```

> **Read first — account safety.** The collector observes a real account's gateway,
> so use a **throwaway/secondary account only**, run **one** persistent session, and
> never let it churn. It is read-only by design (no sends, no REST). The receiver/bot
> side uses the official bot API and carries **no** ban risk. See `SPIKE.md` for the
> audited safety properties.

---

## 0. Prerequisites

- **Node ≥ 20** (tested on 22.20).
- A **throwaway Discord account** (for the collector).
- An **official Discord bot** (for the receiver) — created in step 1.

Install the collector:

```bash
npm install
npx playwright install chromium      # one-time browser download
```

---

## 1. Set up the bot (receiver side)

1. [Discord Developer Portal](https://discord.com/developers/applications) → **New
   Application** → **Bot** → **Reset Token**, copy it → this is your **`BOT_TOKEN`**.
   Leave privileged intents **off** (the bot only posts).
2. **OAuth2 → URL Generator** → scope **`bot`**, permissions **View Channel** +
   **Send Messages** + **Attach Files**. Open the URL, invite the bot to your server.
3. Turn on **Developer Mode** (Discord Settings → Advanced), right-click your
   **destination** channel → **Copy Channel ID** → this is **`DEST_CHANNEL_ID`**.
4. Pick a **shared secret** — any random string — used as `RECEIVER_TOKEN` here and
   `FORWARD_TOKEN` on the collector. Generate one with `openssl rand -hex 32`.

> ⚠️ **`DEST_CHANNEL_ID` must be a *different* channel from the one the collector
> watches.** If they're the same, the bot's repost gets tapped and re-forwarded — an
> infinite loop.

Run it (discord.js is already installed under `examples/receiver`):

```bash
cd examples/receiver
RECEIVER_TOKEN=<shared-secret> BOT_TOKEN=<bot-token> DEST_CHANNEL_ID=<dest-id> npm start
```

The bot logs in first (`[bot] logged in as …`), then the HTTP receiver listens on
`:8787`. Leave it running.

---

## 2. Set up the collector (account side)

In the repo root, create `.env` (copy `.env.example`) and fill in:

```ini
WATCH_CHANNEL_IDS=<channel-id-to-watch>       # comma-separated; the SOURCE channel(s)
FORWARD_URL=http://127.0.0.1:8787             # your running receiver
FORWARD_TOKEN=<shared-secret>                 # MUST equal the receiver's RECEIVER_TOKEN
```

Then start it (in another terminal):

```bash
npm start
```

A headed Chrome window opens. **On first run, log into your throwaway account** in that
window — the login persists in `data/profile`, so later runs start already logged in.
Once you see `gateway connected (observing)`, the tap is live.

---

## 3. Test the loop

Post a message (and an image) in a **watched** channel. Within ~1s it should repost into
your **destination** channel. If the receiver is down, messages buffer to
`data/outbox.jsonl` and drain automatically on the next successful run.

That's it — the collector is now forwarding and the bot is reposting.

---

## Controls & housekeeping

- **Pause / stop** (in the collector's working dir): `touch PAUSE` to pause forwarding
  (`rm PAUSE` to resume), `touch STOP` (or `Ctrl-C`) to shut down gracefully.
- **State** lives under `data/` (gitignored): the logged-in profile, `seen.log` (dedup),
  `outbox.jsonl` (retry buffer), `audit.jsonl` (read-only evidence trail).
- **Deploy note:** in production the receiver runs on your server, so set the collector's
  `FORWARD_URL` to `http://your-server:8787/` (put it behind TLS if it crosses a network).

## Environment reference

**Collector** (repo root `.env`):

| Var | Required | Default | Meaning |
|---|---|---|---|
| `WATCH_CHANNEL_IDS` | ✅ | — | CSV of source channel IDs to forward from |
| `FORWARD_URL` | ✅ | — | receiver endpoint |
| `FORWARD_TOKEN` | ✅ | — | shared secret; must equal receiver `RECEIVER_TOKEN` |
| `WATCH_GUILD_IDS` | | — | CSV guild allow-list (empty = any guild, incl. DMs) |
| `DATA_DIR` | | `data` | state dir (profile, seen/outbox/audit) |
| `PROFILE_DIR` | | `data/profile` | persistent browser profile |
| `INCLUDE_UPDATES` | | `false` | also forward edits (`MESSAGE_UPDATE`) |

**Receiver** (`examples/receiver/.env`):

| Var | Required | Default | Meaning |
|---|---|---|---|
| `RECEIVER_TOKEN` | ✅ | — | shared secret; must equal collector `FORWARD_TOKEN` |
| `BOT_TOKEN` | ✅ | — | official bot token |
| `DEST_CHANNEL_ID` | ✅ | — | channel the bot reposts into / fallback for unmapped (≠ watched channel) |
| `CHANNEL_ROUTES` | | `{}` | optional JSON map `{"<sourceId>":"<destId>"}` — route channels to different destinations |
| `PORT` | | `8787` | HTTP listen port |
| `RECEIVER_PATH` | | `/` | path the receiver accepts POSTs on |
