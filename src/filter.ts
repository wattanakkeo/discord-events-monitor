/**
 * M3 · T3.2 — The forward gate.
 *
 * Every extracted message passes through here before dedup/forward. The rule is
 * deliberately narrow: forward only messages from a watched channel, and — when a
 * guild allow-list is configured — only from a watched guild. This is a pure
 * predicate over already-normalized data (no I/O, no state), so it's trivially
 * testable and cheap to call on every message.
 */
import type { ForwardMessage } from "./gateway/events";
import type { Config } from "./config";

/**
 * True iff `msg` should be forwarded: its channel is in WATCH_CHANNEL_IDS and,
 * when WATCH_GUILD_IDS is non-empty, its guild is in that list too. An empty guild
 * list allows any guild (including DMs, which carry a null guildId).
 */
export function shouldForward(msg: ForwardMessage, cfg: Config): boolean {
  if (!cfg.watchChannelIds.includes(msg.channelId)) return false;
  if (cfg.watchGuildIds.length > 0) {
    if (msg.guildId === null || !cfg.watchGuildIds.includes(msg.guildId)) return false;
  }
  return true;
}
