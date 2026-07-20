/**
 * M2 · T2.2 — Parse decoded gateway payloads and normalize the message events we
 * forward.
 *
 * The decoder (T2.1) yields raw JSON strings. Here we parse the gateway envelope
 * `{ op, t, s, d }` and, for message dispatches, project Discord's message object
 * down to the stable `ForwardMessage` shape the collector POSTs to the user's
 * server (T3.4). Only `MESSAGE_CREATE` counts by default; `MESSAGE_UPDATE` (edits)
 * is opt-in because edit payloads are often partial.
 *
 * Normalization is defensive: Discord's schema drifts and fields are optional, so
 * every field is validated and missing ones degrade to null/[]/"" rather than throw.
 */

/** The gateway envelope. `op` 0 is a Dispatch; `t` names the event; `d` is its data. */
export interface GatewayPayload {
  op: number;
  t: string | null;
  s: number | null;
  d?: unknown;
}

export interface ForwardAttachment {
  url: string;
  filename: string;
  contentType: string | null;
  width: number | null;
  height: number | null;
}

export interface ForwardEmbed {
  imageUrl: string | null;
  thumbnailUrl: string | null;
  title: string | null;
  description: string | null;
}

/** Normalized message forwarded to the user's server (matches the payload contract). */
export interface ForwardMessage {
  messageId: string;
  channelId: string;
  guildId: string | null;
  author: { id: string; username: string; displayName: string | null };
  content: string;
  timestamp: string | null;
  attachments: ForwardAttachment[];
  embeds: ForwardEmbed[];
  /** "create" for new posts; "update" for edits (only when includeUpdates is set). */
  kind: "create" | "update";
}

export interface ExtractOptions {
  /** Also emit edits (MESSAGE_UPDATE). Off by default — edit payloads are often partial. */
  includeUpdates?: boolean;
}

/** Parse a decoded frame into a gateway envelope, or null if it isn't valid JSON with a numeric op. */
export function parseGatewayPayload(json: string): GatewayPayload | null {
  let obj: unknown;
  try {
    obj = JSON.parse(json);
  } catch {
    return null;
  }
  if (typeof obj !== "object" || obj === null) return null;
  const rec = obj as Record<string, unknown>;
  if (typeof rec.op !== "number") return null;
  return {
    op: rec.op,
    t: typeof rec.t === "string" ? rec.t : null,
    s: typeof rec.s === "number" ? rec.s : null,
    d: rec.d,
  };
}

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" ? v : null);
const record = (v: unknown): Record<string, unknown> =>
  typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};

function normAuthor(v: unknown): ForwardMessage["author"] {
  const a = record(v);
  return { id: str(a.id) ?? "", username: str(a.username) ?? "", displayName: str(a.global_name) };
}

function normAttachments(v: unknown): ForwardAttachment[] {
  if (!Array.isArray(v)) return [];
  return v
    .map((raw): ForwardAttachment => {
      const a = record(raw);
      return {
        url: str(a.url) ?? "",
        filename: str(a.filename) ?? "",
        contentType: str(a.content_type),
        width: num(a.width),
        height: num(a.height),
      };
    })
    .filter((a) => a.url.length > 0);
}

function normEmbeds(v: unknown): ForwardEmbed[] {
  if (!Array.isArray(v)) return [];
  return v.map((raw): ForwardEmbed => {
    const e = record(raw);
    return {
      imageUrl: str(record(e.image).url),
      thumbnailUrl: str(record(e.thumbnail).url),
      title: str(e.title),
      description: str(e.description),
    };
  });
}

/**
 * If `payload` is a message dispatch we care about, project it to a ForwardMessage;
 * otherwise return null. A message must carry an id and channel_id to be usable.
 */
export function extractMessage(payload: GatewayPayload, opts: ExtractOptions = {}): ForwardMessage | null {
  if (payload.op !== 0) return null;
  const isCreate = payload.t === "MESSAGE_CREATE";
  const isUpdate = payload.t === "MESSAGE_UPDATE";
  if (!isCreate && !(isUpdate && opts.includeUpdates)) return null;

  const m = record(payload.d);
  const messageId = str(m.id);
  const channelId = str(m.channel_id);
  if (!messageId || !channelId) return null;

  return {
    messageId,
    channelId,
    guildId: str(m.guild_id),
    author: normAuthor(m.author),
    content: str(m.content) ?? "",
    timestamp: str(m.timestamp),
    attachments: normAttachments(m.attachments),
    embeds: normEmbeds(m.embeds),
    kind: isCreate ? "create" : "update",
  };
}
