/**
 * M4 — Environment configuration for the reference receiver + repost bot.
 *
 * This side runs on the USER'S OWN server and talks to Discord ONLY through an
 * official bot token, so there is no ban risk here (unlike the collector). All
 * knobs come from the environment; required vars fail loudly at startup.
 *
 * Kept dependency-free (no zod) on purpose: the receiver's only runtime dep is
 * discord.js, and the HTTP-layer test must run with `node --test` alone.
 */

/** Read a required env var; throw a clear error listing the name if it's blank/absent. */
function required(env, name) {
  const value = env[name];
  if (value === undefined || value.trim() === "") {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value.trim();
}

/** Read an optional env var, falling back to `fallback` when blank/absent. */
function optional(env, name, fallback) {
  const value = env[name];
  return value === undefined || value.trim() === "" ? fallback : value.trim();
}

/** A Discord snowflake: a non-empty run of digits. */
const SNOWFLAKE = /^\d+$/;

/**
 * Parse the optional CHANNEL_ROUTES map (source channel id -> destination channel id).
 * Blank/absent -> {}. Must be a JSON object whose keys and values are all snowflakes;
 * anything else throws at startup so a typo never routes silently.
 *
 * @param {NodeJS.ProcessEnv} env
 * @returns {Record<string, string>}
 */
function parseChannelRoutes(env) {
  const raw = optional(env, "CHANNEL_ROUTES", "");
  if (raw === "") return {};
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('Invalid CHANNEL_ROUTES: must be valid JSON mapping "sourceId":"destId"');
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error('Invalid CHANNEL_ROUTES: must be a JSON object mapping "sourceId":"destId"');
  }
  for (const [src, dest] of Object.entries(parsed)) {
    if (!SNOWFLAKE.test(src) || typeof dest !== "string" || !SNOWFLAKE.test(dest)) {
      throw new Error(
        `Invalid CHANNEL_ROUTES entry ${JSON.stringify(src)}:${JSON.stringify(dest)} — keys and values must be snowflakes (digits only)`,
      );
    }
  }
  return parsed;
}

/**
 * Parse the environment into a typed config object. Defaults to `process.env`;
 * the seam lets tests pass a plain object.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{ port: number, receiverPath: string, receiverToken: string,
 *            botToken: string, destChannelId: string,
 *            channelRoutes: Record<string, string> }}
 */
export function loadConfig(env = process.env) {
  const portRaw = optional(env, "PORT", "8787");
  const port = Number.parseInt(portRaw, 10);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`Invalid PORT: ${portRaw} (must be an integer 1-65535)`);
  }

  // Path the receiver accepts POSTs on. Normalize to a leading slash.
  let receiverPath = optional(env, "RECEIVER_PATH", "/");
  if (!receiverPath.startsWith("/")) receiverPath = `/${receiverPath}`;

  return {
    port,
    receiverPath,
    receiverToken: required(env, "RECEIVER_TOKEN"),
    botToken: required(env, "BOT_TOKEN"),
    destChannelId: required(env, "DEST_CHANNEL_ID"),
    channelRoutes: parseChannelRoutes(env),
  };
}
