/**
 * M4 · T4.1 — HTTP receiver.
 *
 * A minimal server built on the built-in `node:http` (no web framework). It accepts
 * the collector's forwarded messages and hands each accepted payload to the repost
 * bot (T4.2) via an injected `repost(payload)` function.
 *
 * Contract:
 *  - Only `POST` to the configured path is accepted; anything else → 405.
 *  - `authorization: Bearer <RECEIVER_TOKEN>` is required → 401 on missing/mismatch.
 *  - Body must be valid JSON with required fields (`messageId`, `channelId`) →
 *    400 on malformed JSON or missing fields.
 *  - On accept → 202 and the payload is dispatched to `repost` (fire-and-forget;
 *    a slow/failing repost must not block the HTTP ack).
 *
 * `createReceiver` takes the `repost` function as a dependency so the HTTP behavior
 * is testable with a stub — no real Discord, no discord.js needed to run the test.
 */
import { createServer } from "node:http";

/** Cap the request body so a hostile/oversized POST can't exhaust memory. */
const MAX_BODY_BYTES = 5 * 1024 * 1024;

/** Send a JSON response with the given status. */
function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { "content-type": "application/json" });
  res.end(body);
}

/**
 * Extract the bearer token from an Authorization header. Returns null if absent
 * or not in `Bearer <token>` form.
 * @param {string | undefined} header
 * @returns {string | null}
 */
function parseBearer(header) {
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1].trim() : null;
}

/**
 * Read the full request body (up to a size cap) as a string.
 * @param {import("node:http").IncomingMessage} req
 * @returns {Promise<string>}
 */
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

/** True when the parsed value has the minimum required fields of the contract. */
function hasRequiredFields(payload) {
  return (
    payload !== null &&
    typeof payload === "object" &&
    typeof payload.messageId === "string" &&
    payload.messageId.length > 0 &&
    typeof payload.channelId === "string" &&
    payload.channelId.length > 0
  );
}

/**
 * Build the HTTP receiver. Returns a `node:http` server that has NOT started
 * listening — the caller decides when to `listen()`.
 *
 * @param {(payload: object) => Promise<boolean> | boolean} repost
 *   Called with each accepted payload. Errors are caught & logged, never surfaced
 *   to the HTTP client (delivery is best-effort after the 202 ack).
 * @param {{ receiverToken: string, receiverPath?: string,
 *           logger?: Pick<Console, "log" | "warn" | "error"> }} config
 * @returns {import("node:http").Server}
 */
export function createReceiver(repost, config) {
  const path = config.receiverPath ?? "/";
  const log = config.logger ?? console;

  return createServer(async (req, res) => {
    // Match on pathname only; ignore any query string.
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname !== path) {
      sendJson(res, 404, { error: "not found" });
      return;
    }

    if (req.method !== "POST") {
      res.setHeader("allow", "POST");
      sendJson(res, 405, { error: "method not allowed" });
      return;
    }

    const token = parseBearer(req.headers["authorization"]);
    if (token === null || token !== config.receiverToken) {
      sendJson(res, 401, { error: "unauthorized" });
      return;
    }

    let raw;
    try {
      raw = await readBody(req);
    } catch (err) {
      log.warn(`[receiver] body read failed: ${err.message}`);
      sendJson(res, 400, { error: "invalid body" });
      return;
    }

    let payload;
    try {
      payload = JSON.parse(raw);
    } catch {
      sendJson(res, 400, { error: "malformed JSON" });
      return;
    }

    if (!hasRequiredFields(payload)) {
      sendJson(res, 400, { error: "missing required fields: messageId, channelId" });
      return;
    }

    // Ack immediately; dispatch to the bot without blocking the HTTP response.
    // Delivery is best-effort — the bot logs and continues on its own failures.
    sendJson(res, 202, { ok: true });
    Promise.resolve()
      .then(() => repost(payload))
      .catch((err) => log.error(`[receiver] repost dispatch failed:`, err));
  });
}
