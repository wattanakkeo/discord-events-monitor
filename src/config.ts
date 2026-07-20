/**
 * M3 · T3.1 — Runtime configuration for the filter / dedup / forward pipeline.
 *
 * The collector is passive: it watches a fixed set of channels (optionally scoped
 * to specific guilds) and POSTs every new message to the USER'S OWN server. All of
 * that is driven from the environment and validated here once, up front, so a
 * mis-set var fails loudly at startup rather than silently forwarding nothing (or,
 * worse, forwarding from the wrong place).
 *
 * zod owns the shape/defaults; the small env helpers below own the string→typed
 * coercion (CSV lists, numbers, booleans) since env vars are always strings. The
 * schema is intentionally minimal — no Discord/connection knobs live here; this
 * module only concerns local processing and the outbound POST.
 */
import { z } from "zod";

/** A Discord snowflake as it appears in env: a non-empty run of digits. */
const snowflake = z.string().regex(/^\d+$/, "must be a snowflake (digits only)");

const ConfigSchema = z.object({
  // Channels to forward from — required and non-empty; an empty watch list would
  // mean the collector forwards nothing, which is almost never intended.
  watchChannelIds: z.array(snowflake).min(1, "at least one channel id is required"),
  // Guild allow-list. Empty = allow any guild (DMs have no guild id, so leaving
  // this empty is what lets DM channels through too).
  watchGuildIds: z.array(snowflake).default([]),
  // The user's server: where each new message is POSTed, and the bearer token for it.
  forwardUrl: z.string().url("must be a valid URL"),
  forwardToken: z.string().min(1, "is required"),
  // On-disk state. `seen.log` (dedup) and `outbox.jsonl` (failed-POST buffer) live
  // under dataDir; the persistent browser profile lives under profileDir.
  dataDir: z.string().min(1).default("data"),
  profileDir: z.string().min(1).default("data/profile"),
  // Feeds ExtractOptions.includeUpdates — off by default because edit payloads are
  // often partial (see src/gateway/events.ts).
  includeUpdates: z.boolean().default(false),
});

export type Config = z.infer<typeof ConfigSchema>;

// --- env coercion helpers --------------------------------------------------
// Ported from the reference monitor config: env values are always strings (or
// absent), so normalize them to the shapes the schema expects and let missing /
// blank values fall through to `undefined` so schema defaults apply.

/** Split a comma-separated env value into trimmed, non-empty items. */
const csv = (value: string | undefined): string[] =>
  (value ?? "")
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean);

/** Coerce a truthy-ish env string to boolean; blank/absent → undefined (use default). */
const boolOrUndefined = (value: string | undefined): boolean | undefined =>
  value === undefined || value.trim() === "" ? undefined : /^(true|1|yes|on)$/i.test(value.trim());

/**
 * Parse the environment into a typed Config, throwing a single clear error that
 * lists every invalid/missing field. Defaults to `process.env`; the seam exists so
 * tests can pass a plain object.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const result = ConfigSchema.safeParse({
    watchChannelIds: csv(env.WATCH_CHANNEL_IDS),
    watchGuildIds: csv(env.WATCH_GUILD_IDS),
    forwardUrl: env.FORWARD_URL,
    forwardToken: env.FORWARD_TOKEN,
    dataDir: env.DATA_DIR?.trim() || undefined,
    profileDir: env.PROFILE_DIR?.trim() || undefined,
    includeUpdates: boolOrUndefined(env.INCLUDE_UPDATES),
  });
  if (!result.success) {
    const details = result.error.issues
      .map((i) => `  - ${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("\n");
    throw new Error(`Invalid configuration:\n${details}`);
  }
  return result.data;
}
