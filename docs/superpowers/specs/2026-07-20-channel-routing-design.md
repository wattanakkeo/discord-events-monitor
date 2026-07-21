# Per-channel destination routing — design

- **Date:** 2026-07-20
- **Component:** `examples/receiver/` (reference receiver + repost bot)
- **Status:** Approved — ready for implementation planning
- **Model routing:** Opus (non-ban-risk). This touches only the receiver/bot side, which
  uses the official bot API; no collector or gateway (ban-risk) code changes.

## Problem

The receiver reposts **every** forwarded message to a single `DEST_CHANNEL_ID`. A user
watching multiple source channels cannot send them to different destinations — e.g. route
source channel 1 → destination A, and source channels 2 and 3 → destination B.

## Goal

Let the receiver choose each message's destination based on its **source channel**, with a
fallback for unmapped channels. Fully backward-compatible: existing single-destination
setups keep working with no config change.

## Non-goals / out of scope

- **Collector changes** — none. The collector already stamps each payload with its source
  `channelId` and filters to `WATCH_CHANNEL_IDS`; routing is purely a receiver concern.
- **One source → many destinations.** A source maps to exactly one destination (a JSON
  object enforces unique keys). Fan-out to several destinations is out of scope.
- **Collector-side routing (per-channel `FORWARD_URL`s / multiple receivers).** Rejected:
  more moving parts, and only useful when destinations live on separate servers with
  separate bots — not this use case.

## Design

All routing lives in `examples/receiver/`. A new optional `CHANNEL_ROUTES` map (source
channel ID → destination channel ID) is consulted per message; when a message's source
channel is not in the map, delivery falls back to `DEST_CHANNEL_ID`. One bot posts to all
destinations.

### Config (`examples/receiver/.env`, parsed in `config.mjs`)

| Var | Required | Meaning |
|---|---|---|
| `DEST_CHANNEL_ID` | ✅ (unchanged) | **Fallback** destination for any source channel not in `CHANNEL_ROUTES`. |
| `CHANNEL_ROUTES` | optional (new) | JSON object `{"<sourceChannelId>":"<destChannelId>", …}`. Absent/blank → `{}`. |

Example:

```ini
DEST_CHANNEL_ID=999000111222333444
CHANNEL_ROUTES={"111111111111111111":"aaaaaaaaaaaaaaaaaa","222222222222222222":"bbbbbbbbbbbbbbbbbb","333333333333333333":"bbbbbbbbbbbbbbbbbb"}
```

Here source `222…` and `333…` both route to `bbb…` (many-to-one); anything else → `DEST_CHANNEL_ID`.

`loadConfig()`'s return shape gains `channelRoutes` (a plain object, `{}` when unset):

```js
{ port, receiverPath, receiverToken, botToken, destChannelId, channelRoutes }
```

### Parsing & validation (`config.mjs`)

Add a helper that parses `CHANNEL_ROUTES`:

1. Blank/absent → `{}`.
2. `JSON.parse` the value; it must be a non-null, non-array **object** — otherwise throw
   `Invalid CHANNEL_ROUTES: must be a JSON object mapping "sourceId":"destId"`.
3. Every key and every value must match `^\d+$` (a snowflake) — otherwise throw an error
   naming the offending entry.

Failures throw at startup, consistent with the existing `required()` behavior (fail loudly
before the bot logs in, so a typo never runs silently).

### Destination selection (`bot.mjs`)

Add a pure, exported helper:

```js
export function destinationFor(payload, config) {
  return config.channelRoutes[payload.channelId] ?? config.destChannelId;
}
```

`repost(payload)` changes only its first step: resolve the channel from
`destinationFor(payload, config)` instead of the fixed `config.destChannelId`. Everything
downstream is unchanged — channel cache/fetch, `formatContent`, image re-upload with the
expiring-URL fallback, the per-message `try/catch`, and the text-only last-ditch send. A
route pointing at a channel the bot cannot resolve or post to is already handled by the
existing path (`could not resolve dest channel <id>` / `failed to repost <id>` → logged,
returns `false`, never crashes); it now simply names the specific per-route channel.

### Backward compatibility

No `CHANNEL_ROUTES` (or `{}`) → `destinationFor()` always returns `destChannelId` →
behavior identical to today. No migration needed.

## Testing

Runs under the existing `examples/receiver` suite (`node --test`, no discord.js needed):

- **`destinationFor()`**
  - mapped source → its mapped destination
  - unmapped source → `DEST_CHANNEL_ID` (fallback)
  - two sources sharing a destination (many-to-one) both resolve to it
- **`CHANNEL_ROUTES` parsing** (via `loadConfig()` with a stub env object)
  - valid JSON object → parsed map
  - absent / blank → `{}`
  - invalid JSON → throws
  - JSON array or non-object (e.g. `"5"`, `[]`) → throws
  - non-snowflake key or value → throws

## Documentation

- `examples/receiver/.env.example` and `examples/receiver/README.md`: document
  `CHANNEL_ROUTES` with a short routing example and the fallback semantics.
- `QUICKSTART.md`: one-line pointer that multiple channels can route to different
  destinations via `CHANNEL_ROUTES`.

## Operational notes

- The bot must be a member of **every** destination channel's server with **View Channel**
  and **Send Messages** (plus **Attach Files** for image re-uploads) — the same requirement
  as the single-destination setup, applied to each destination.
- Source channels named in `CHANNEL_ROUTES` should also appear in the collector's
  `WATCH_CHANNEL_IDS`; a route for a channel the collector doesn't watch simply never fires
  (harmless).
