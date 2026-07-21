# Receiver + Repost Bot (reference)

The **receiving side** of `discord-monitor`. It runs on **your own server**, accepts
the collector's forwarded messages over HTTP, and reposts them to a destination
channel via an **official Discord bot**.

> **Zero ban risk.** Unlike the collector (which taps a real account's gateway and
> must be treated as ban-prone), this side talks to Discord **only through the
> official bot API** with a bot token. It is fully ToS-compliant.

This is a **standalone package**, isolated from the collector: its only runtime
dependency is `discord.js`, and it never imports collector source.

---

## Architecture

```
collector  --POST-->  receiver (node:http, T4.1)  --repost()-->  bot (discord.js, T4.2)  -->  Discord channel
```

- `receiver.mjs` — `createReceiver(repost, config)`: the `node:http` server. Validates
  method / auth / body, then calls the injected `repost(payload)`.
- `bot.mjs` — `createBot(config)`: the discord.js client. Exposes `login()`,
  `repost(payload)`, `destroy()`.
- `server.mjs` — the entrypoint. **Logs the bot in and waits for it to be ready,
  then** starts the HTTP listener, so the receiver only ever accepts a payload once
  the bot can actually post it.
- `config.mjs` — env parsing (dependency-free).

---

## 1. Create and invite an official bot

1. Go to the [Discord Developer Portal](https://discord.com/developers/applications)
   → **New Application**.
2. Open **Bot** → **Add Bot** → **Reset Token** and copy the token → `BOT_TOKEN`.
   (No privileged intents are needed — the bot only *posts*, it never reads message
   content.)
3. Open **OAuth2 → URL Generator**: scope `bot`, permissions **View Channel** and
   **Send Messages** (add **Attach Files** so re-uploaded images work). Open the
   generated URL and invite the bot to your server.
4. In Discord (Developer Mode on), right-click the destination channel → **Copy
   Channel ID** → `DEST_CHANNEL_ID`. The bot must be able to see and post there.

## 2. Configure

Copy `.env.example` to `.env` (or export the vars) and fill in:

| Var | Required | Default | Meaning |
| --- | --- | --- | --- |
| `RECEIVER_TOKEN` | ✅ | — | Bearer token the collector must send. **Must equal the collector's `FORWARD_TOKEN`.** |
| `BOT_TOKEN` | ✅ | — | Official bot token from the Developer Portal. |
| `DEST_CHANNEL_ID` | ✅ | — | Channel the bot reposts into — and the **fallback** for any source channel not in `CHANNEL_ROUTES`. |
| `CHANNEL_ROUTES` | | `{}` | Optional per-channel routing: JSON map `{"<sourceId>":"<destId>", …}` (see below). |
| `PORT` | | `8787` | HTTP listen port. |
| `RECEIVER_PATH` | | `/` | Path the receiver accepts POSTs on. |

Point the collector's `FORWARD_URL` at this receiver, e.g.
`http://your-server:8787/`, and set its `FORWARD_TOKEN` to the same value as
`RECEIVER_TOKEN`.

### Routing multiple channels to different destinations

By default every message goes to `DEST_CHANNEL_ID`. To send different **source**
channels to different **destination** channels, set `CHANNEL_ROUTES` to a JSON map of
`sourceChannelId → destChannelId`. Any watched channel not in the map falls back to
`DEST_CHANNEL_ID`; repeat a destination value for many-to-one.

```bash
# route ch1 → A, and ch2 & ch3 → B; everything else → DEST_CHANNEL_ID
CHANNEL_ROUTES='{"111111111111111111":"444444444444444444","222222222222222222":"555555555555555555","333333333333333333":"555555555555555555"}'
```

Keys and values must be snowflakes (digits) — a malformed map fails loudly at startup.
The bot must be a member of **every** destination's server with View Channel + Send
Messages (+ Attach Files). Source channels here should also be in the collector's
`WATCH_CHANNEL_IDS` (a route for an unwatched channel simply never fires).

## 3. Install & run

```bash
cd examples/receiver
npm install          # installs discord.js (the only runtime dep)
RECEIVER_TOKEN=... BOT_TOKEN=... DEST_CHANNEL_ID=... npm start
```

The bot logs in first; once ready, the receiver starts listening.

## 4. Test

The HTTP behavior has a **dependency-free** test suite (built-in `node:test`, a stub
`repost`, no real Discord):

```bash
node --test
```

---

## Payload contract

The collector `POST`s to `{FORWARD_URL}` with header
`authorization: Bearer {FORWARD_TOKEN}` and this JSON body:

```json
{
  "messageId": "snowflake",
  "channelId": "snowflake",
  "guildId": "snowflake|null",
  "author": { "id": "snowflake", "username": "name", "displayName": "name|null" },
  "content": "raw text",
  "timestamp": "ISO-8601|null",
  "attachments": [
    { "url": "cdn-signed-url", "filename": "x.png", "contentType": "image/png|null", "width": 800, "height": 600 }
  ],
  "embeds": [
    { "imageUrl": "…|null", "thumbnailUrl": "…|null", "title": "…|null", "description": "…|null" }
  ],
  "kind": "create|update"
}
```

**Responses:** `202` accepted · `401` missing/bad token · `400` malformed JSON or
missing required fields (`messageId`, `channelId`) · `405` non-POST · `404` wrong path.

> **Note on attachments:** the CDN URLs are **signed and expiring**. The bot
> **re-uploads the image bytes** (fetch → send as an attachment) so images survive;
> if a fetch fails (e.g. the URL already expired), it falls back to posting the URL.
> Point the collector here promptly so links are still live.
