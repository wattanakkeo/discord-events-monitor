/**
 * M3 · T3.4 — Deliver forwarded messages to the user's server.
 *
 * A `ForwardMessage` already matches the POST contract 1:1, so building the body is
 * a projection (we also carry `kind`). Delivery is an outbound POST to the user's
 * own `FORWARD_URL` with a bearer token — NEVER to Discord; this module does no
 * Discord I/O at all, keeping the read-only guarantee intact.
 *
 * Reliability is two-layered:
 *  1. Per-send exponential backoff (ported from the reference sse-client), to ride
 *     out transient failures without hammering the server.
 *  2. A durable outbox: if a message still can't be delivered after all retries, its
 *     payload is appended to `${dataDir}/outbox.jsonl` (one JSON object per line) so
 *     nothing is lost. `drainOutbox()` re-sends buffered payloads and rewrites the
 *     file with only the ones that still failed.
 *
 * All timing is injectable (the `sleep` seam + `maxRetries`) so tests run instantly
 * and deterministically with a fake `fetch` — no real network, no real clock.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ForwardMessage } from "./gateway/events";
import type { Config } from "./config";

/** The POST body sent to the user's server. Fields map 1:1 from ForwardMessage. */
export interface ForwardPayload {
  messageId: string;
  channelId: string;
  guildId: string | null;
  author: { id: string; username: string; displayName: string | null };
  content: string;
  timestamp: string | null;
  attachments: ForwardMessage["attachments"];
  embeds: ForwardMessage["embeds"];
  kind: "create" | "update";
}

/** Project a normalized message into the exact POST body (already the same shape). */
export function buildPayload(msg: ForwardMessage): ForwardPayload {
  return {
    messageId: msg.messageId,
    channelId: msg.channelId,
    guildId: msg.guildId,
    author: msg.author,
    content: msg.content,
    timestamp: msg.timestamp,
    attachments: msg.attachments,
    embeds: msg.embeds,
    kind: msg.kind,
  };
}

const INITIAL_RETRY_MS = 500;
const MAX_RETRY_MS = 15_000;

/**
 * Outcome of one delivery. `reason` (present when `ok` is false) names the LAST
 * failure seen — "HTTP 503", "ECONNREFUSED" — so the operator log can say WHY a
 * message was buffered instead of a bare boolean that hides a dead receiver.
 */
export interface ForwardResult {
  ok: boolean;
  reason?: string;
}

/**
 * A human-useful one-liner for a failed fetch. Undici wraps the interesting part
 * ("connect ECONNREFUSED …") in `cause` under a generic "fetch failed" TypeError,
 * so prefer the cause's code, then its message, then the error itself.
 */
function describeTransportError(err: unknown): string {
  if (err instanceof Error) {
    const cause = err.cause as { code?: unknown; message?: unknown } | undefined;
    if (typeof cause?.code === "string") return cause.code;
    if (typeof cause?.message === "string") return cause.message;
    return err.message;
  }
  return String(err);
}

/** Seams the forwarder depends on, defaulted for production and overridable in tests. */
export interface ForwarderDeps {
  /** HTTP transport. Defaults to the global `fetch`. */
  fetch?: typeof fetch;
  /** Async delay between retries. Defaults to a real timer; tests pass a no-op. */
  sleep?: (ms: number) => Promise<void>;
  /** Total attempts per delivery (1 initial + retries). Kept small in tests. */
  maxRetries?: number;
}

const realSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Parse outbox file contents (one JSON payload per line) into payloads. */
function parseOutbox(raw: string): ForwardPayload[] {
  return raw
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line) as ForwardPayload);
}

/**
 * Forwards messages to the user's server with retry + a durable outbox fallback.
 * Construct once and reuse; it holds no per-message state beyond the config/deps.
 */
export class Forwarder {
  private readonly outboxFile: string;
  private readonly doFetch: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly maxRetries: number;
  /** Guards against two overlapping drains racing on the outbox rewrite. */
  private draining = false;

  constructor(
    private readonly cfg: Config,
    deps: ForwarderDeps = {},
  ) {
    this.outboxFile = join(cfg.dataDir, "outbox.jsonl");
    // Bind fetch to undefined so `this` isn't the Forwarder (fetch is a free function).
    this.doFetch = deps.fetch ?? fetch;
    this.sleep = deps.sleep ?? realSleep;
    // Default: 1 initial attempt + 5 retries. Retries must be >= 1 for the loop.
    this.maxRetries = deps.maxRetries ?? 5;
    mkdirSync(dirname(this.outboxFile), { recursive: true });
  }

  /**
   * Forward one message. Retries with exponential backoff; on total failure buffers
   * the payload to the outbox and resolves `{ ok: false, reason }` (never throws).
   * Resolves `{ ok: true }` once the server accepts it (2xx).
   */
  async forward(msg: ForwardMessage): Promise<ForwardResult> {
    const payload = buildPayload(msg);
    const result = await this.postWithRetry(payload);
    if (!result.ok) this.appendOutbox(payload);
    return result;
  }

  /**
   * Re-send everything buffered in the outbox. Delivered payloads are dropped; any
   * that still fail are kept for the next drain. Returns how many were delivered.
   */
  async drainOutbox(): Promise<number> {
    // A drain can now overlap live forwarding (the entrypoint no longer awaits it),
    // so a second concurrent pass would re-send the same payloads and clobber the
    // first one's rewrite. One at a time.
    if (this.draining) return 0;
    if (!existsSync(this.outboxFile)) return 0;

    this.draining = true;
    try {
      // Snapshot the file: we own exactly these bytes. A drain takes as long as the
      // retry ladder allows, and `forward()` appends to this same file throughout —
      // those appends must survive the rewrite below, so remember where ours ended.
      const snapshot = readFileSync(this.outboxFile, "utf8");
      const payloads = parseOutbox(snapshot);
      if (payloads.length === 0) return 0;

      const stillFailed: ForwardPayload[] = [];
      let delivered = 0;
      for (const payload of payloads) {
        // Deliver in order; parallelism could reorder or overload the server.
        const { ok } = await this.postWithRetry(payload);
        if (ok) delivered += 1;
        else stillFailed.push(payload);
      }

      // Everything past our snapshot was appended mid-drain — carry it through
      // verbatim rather than overwriting it with a stale view of the file.
      const appended = readFileSync(this.outboxFile, "utf8").slice(snapshot.length);
      this.rewriteOutbox(stillFailed, appended);
      return delivered;
    } finally {
      this.draining = false;
    }
  }

  /** POST once, retrying with exponential backoff up to `maxRetries` times. */
  private async postWithRetry(payload: ForwardPayload): Promise<ForwardResult> {
    let retryMs = INITIAL_RETRY_MS;
    let last: ForwardResult = { ok: false, reason: "not attempted" };
    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      // Retries are inherently sequential — attempt, then back off before the next.
      last = await this.postOnce(payload);
      if (last.ok) return last;
      if (attempt < this.maxRetries) {
        await this.sleep(retryMs);
        retryMs = Math.min(retryMs * 2, MAX_RETRY_MS);
      }
    }
    return last;
  }

  /** A single POST attempt. Any non-2xx or thrown transport error counts as failure. */
  private async postOnce(payload: ForwardPayload): Promise<ForwardResult> {
    try {
      const res = await this.doFetch(this.cfg.forwardUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${this.cfg.forwardToken}`,
        },
        body: JSON.stringify(payload),
      });
      return res.ok ? { ok: true } : { ok: false, reason: `HTTP ${res.status}` };
    } catch (err) {
      return { ok: false, reason: describeTransportError(err) };
    }
  }

  private appendOutbox(payload: ForwardPayload): void {
    appendFileSync(this.outboxFile, `${JSON.stringify(payload)}\n`);
  }

  /** Rewrite with the undelivered payloads, preserving any raw lines appended mid-drain. */
  private rewriteOutbox(payloads: ForwardPayload[], appended = ""): void {
    const body = payloads.map((p) => JSON.stringify(p)).join("\n");
    writeFileSync(this.outboxFile, (body.length ? `${body}\n` : "") + appended);
  }
}
