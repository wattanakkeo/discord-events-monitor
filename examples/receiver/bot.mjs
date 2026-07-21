/**
 * M4 · T4.2 — Repost bot.
 *
 * An official discord.js client (bot token) that posts each accepted payload to a
 * destination channel. This is the ToS-compliant side: it uses the official bot
 * API and carries ZERO ban risk, unlike the collector.
 *
 * Design notes:
 *  - `createBot()` returns a small handle: `login()` (resolves once the client is
 *    ready), `repost(payload)`, and `destroy()`. The receiver awaits `login()`
 *    before it starts accepting payloads, so we never try to post before ready.
 *  - Attachment CDN URLs from the collector are SIGNED/EXPIRING. We therefore try
 *    to re-upload the image bytes (fetch → send as a discord.js attachment) rather
 *    than link them; if the fetch fails (e.g. already expired), we fall back to
 *    posting the bare URL so the message still carries context.
 *  - Resilience is the top priority: a bad/expired attachment or a single send
 *    failure must never crash the process. Everything is wrapped; we log and move on.
 */
import { Client, GatewayIntentBits, AttachmentBuilder } from "discord.js";

/** Max bytes we'll re-upload for one image. Discord's default upload cap is ~25MB;
 *  we stay well under to avoid rejects and keep memory bounded. */
const MAX_REUPLOAD_BYTES = 8 * 1024 * 1024;

/** Discord's hard limit on message content length. We truncate to stay under it. */
const MAX_CONTENT_LEN = 2000;

/**
 * Collect candidate image sources from a payload, in priority order:
 * attachments first (real uploads), then embed image/thumbnail URLs.
 * @param {object} payload
 * @returns {{ url: string, filename: string }[]}
 */
function collectImageSources(payload) {
  const sources = [];
  for (const att of payload.attachments ?? []) {
    if (att && typeof att.url === "string" && att.url) {
      sources.push({ url: att.url, filename: att.filename || "attachment" });
    }
  }
  for (const emb of payload.embeds ?? []) {
    if (emb && typeof emb.imageUrl === "string" && emb.imageUrl) {
      sources.push({ url: emb.imageUrl, filename: "embed-image" });
    }
    if (emb && typeof emb.thumbnailUrl === "string" && emb.thumbnailUrl) {
      sources.push({ url: emb.thumbnailUrl, filename: "embed-thumbnail" });
    }
  }
  return sources;
}

/**
 * Build the text header for a repost: display name (falling back to username) and
 * the original content. `kind:"update"` is annotated so edits are distinguishable.
 * @param {object} payload
 * @returns {string}
 */
function formatContent(payload) {
  const author = payload.author ?? {};
  const name = author.displayName || author.username || "unknown";
  const editTag = payload.kind === "update" ? " (edited)" : "";
  const body = typeof payload.content === "string" ? payload.content : "";
  const header = `**${name}**${editTag}:`;
  const text = body ? `${header}\n${body}` : header;
  return text.length > MAX_CONTENT_LEN ? `${text.slice(0, MAX_CONTENT_LEN - 1)}…` : text;
}

/**
 * Try to fetch image bytes for re-upload. Returns an AttachmentBuilder on success,
 * or null on any failure (expired URL, non-image, too big, network error) so the
 * caller can fall back to linking.
 * @param {{ url: string, filename: string }} src
 * @param {typeof fetch} doFetch
 * @returns {Promise<AttachmentBuilder | null>}
 */
async function tryFetchAttachment(src, doFetch) {
  try {
    const res = await doFetch(src.url);
    if (!res.ok) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength === 0 || buf.byteLength > MAX_REUPLOAD_BYTES) return null;
    return new AttachmentBuilder(buf, { name: src.filename });
  } catch {
    return null;
  }
}

/**
 * Choose the destination channel for a payload: its source-channel route if one exists,
 * else the fallback DEST_CHANNEL_ID. Pure — no I/O — so it's unit-testable on its own.
 *
 * @param {{ channelId: string }} payload
 * @param {{ channelRoutes: Record<string, string>, destChannelId: string }} config
 * @returns {string} the destination channel id
 */
export function destinationFor(payload, config) {
  return config.channelRoutes[payload.channelId] ?? config.destChannelId;
}

/**
 * Create the repost bot. Nothing connects until `login()` is called.
 *
 * @param {{ botToken: string, destChannelId: string }} config
 * @param {{ fetch?: typeof fetch, logger?: Pick<Console, "log" | "warn" | "error"> }} [deps]
 * @returns {{ login: () => Promise<void>, repost: (payload: object) => Promise<boolean>, destroy: () => Promise<void> }}
 */
export function createBot(config, deps = {}) {
  const doFetch = deps.fetch ?? fetch;
  const log = deps.logger ?? console;

  // GatewayIntentBits.Guilds is enough to resolve/post to a guild channel; we never
  // read message content, so no privileged intents are required.
  const client = new Client({ intents: [GatewayIntentBits.Guilds] });

  let readyPromise = null;

  async function login() {
    if (!readyPromise) {
      readyPromise = new Promise((resolve, reject) => {
        client.once("clientReady", () => {
          log.log(`[bot] logged in as ${client.user?.tag ?? "unknown"}`);
          resolve();
        });
        client.once("error", reject);
        // login() itself rejects on a bad token; surface that too.
        client.login(config.botToken).catch(reject);
      });
    }
    return readyPromise;
  }

  /**
   * Post one payload to the destination channel. Never throws: returns false on
   * any failure (unresolvable channel, send error) after logging.
   */
  async function repost(payload) {
    // Route by source channel, falling back to DEST_CHANNEL_ID when unmapped.
    const destId = destinationFor(payload, config);
    let channel;
    try {
      // Prefer cache, fall back to a fetch (covers cold start / uncached channels).
      channel = client.channels.cache.get(destId) ?? (await client.channels.fetch(destId));
    } catch (err) {
      log.error(`[bot] could not resolve dest channel ${destId}:`, err);
      return false;
    }
    if (!channel || typeof channel.send !== "function") {
      log.error(`[bot] dest channel ${destId} is not a sendable text channel`);
      return false;
    }

    const content = formatContent(payload);
    const sources = collectImageSources(payload);

    // Re-upload image bytes where we can; collect URLs we couldn't fetch to append.
    const files = [];
    const fallbackUrls = [];
    for (const src of sources) {
      const attachment = await tryFetchAttachment(src, doFetch);
      if (attachment) files.push(attachment);
      else fallbackUrls.push(src.url);
    }

    let body = content;
    if (fallbackUrls.length) {
      // Append expired/unfetchable URLs as links so context isn't fully lost.
      const linkBlock = fallbackUrls.join("\n");
      body = `${body}\n${linkBlock}`.slice(0, MAX_CONTENT_LEN);
    }

    try {
      await channel.send({ content: body, files });
      return true;
    } catch (err) {
      // A single send failure (e.g. a rejected attachment) must not crash us.
      log.error(`[bot] failed to repost message ${payload.messageId ?? "?"}:`, err);
      // Last-ditch: try text-only so at least the content lands.
      if (files.length) {
        try {
          await channel.send({ content: body });
          return true;
        } catch (err2) {
          log.error(`[bot] text-only fallback also failed:`, err2);
        }
      }
      return false;
    }
  }

  async function destroy() {
    try {
      await client.destroy();
    } catch {
      // Nothing actionable on teardown failure.
    }
  }

  return { login, repost, destroy };
}
