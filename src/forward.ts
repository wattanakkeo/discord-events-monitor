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

/**
 * Forwards messages to the user's server with retry + a durable outbox fallback.
 * Construct once and reuse; it holds no per-message state beyond the config/deps.
 */
export class Forwarder {
  private readonly outboxFile: string;
  private readonly doFetch: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly maxRetries: number;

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
   * the payload to the outbox and returns false (never throws). Returns true once
   * the server accepts it (2xx).
   */
  async forward(msg: ForwardMessage): Promise<boolean> {
    const payload = buildPayload(msg);
    const ok = await this.postWithRetry(payload);
    if (!ok) this.appendOutbox(payload);
    return ok;
  }

  /**
   * Re-send everything buffered in the outbox. Delivered payloads are dropped; any
   * that still fail are kept for the next drain. Returns how many were delivered.
   */
  async drainOutbox(): Promise<number> {
    if (!existsSync(this.outboxFile)) return 0;
    const payloads = this.readOutbox();
    if (payloads.length === 0) return 0;

    const stillFailed: ForwardPayload[] = [];
    let delivered = 0;
    for (const payload of payloads) {
      // Deliver in order; parallelism could reorder or overload the server.
      const ok = await this.postWithRetry(payload);
      if (ok) delivered += 1;
      else stillFailed.push(payload);
    }
    this.rewriteOutbox(stillFailed);
    return delivered;
  }

  /** POST once, retrying with exponential backoff up to `maxRetries` times. */
  private async postWithRetry(payload: ForwardPayload): Promise<boolean> {
    let retryMs = INITIAL_RETRY_MS;
    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      // Retries are inherently sequential — attempt, then back off before the next.
      if (await this.postOnce(payload)) return true;
      if (attempt < this.maxRetries) {
        await this.sleep(retryMs);
        retryMs = Math.min(retryMs * 2, MAX_RETRY_MS);
      }
    }
    return false;
  }

  /** A single POST attempt. Any non-2xx or thrown transport error counts as failure. */
  private async postOnce(payload: ForwardPayload): Promise<boolean> {
    try {
      const res = await this.doFetch(this.cfg.forwardUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${this.cfg.forwardToken}`,
        },
        body: JSON.stringify(payload),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  private appendOutbox(payload: ForwardPayload): void {
    appendFileSync(this.outboxFile, `${JSON.stringify(payload)}\n`);
  }

  private readOutbox(): ForwardPayload[] {
    return readFileSync(this.outboxFile, "utf8")
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => JSON.parse(line) as ForwardPayload);
  }

  private rewriteOutbox(payloads: ForwardPayload[]): void {
    const body = payloads.map((p) => JSON.stringify(p)).join("\n");
    writeFileSync(this.outboxFile, body.length ? `${body}\n` : "");
  }
}
