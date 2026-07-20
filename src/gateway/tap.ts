import type { Page, WebSocket as PlaywrightWebSocket } from "playwright";

/**
 * M1 · T1.2/T1.3 — Passive gateway tap (ban-risk / Fable-owned).
 *
 * Attaches to the WebSocket the real Discord web client ALREADY opened and
 * forwards each received binary frame downstream (to the decoder at T2.1). This
 * is the core of the whole low-risk premise, so the safety properties here are
 * load-bearing:
 *
 *   - We only OBSERVE. `page.on('websocket')` hands us Playwright's `WebSocket`,
 *     which is a read-only CDP view of the client's socket — it has no `send`,
 *     no `close`, no way to transmit. We NEVER open our own connection
 *     (`new WebSocket`) and NEVER call Discord's REST with the account token.
 *   - Sent frames are COUNTED, never read. The client's IDENTIFY frame (op 2)
 *     carries the account token in its payload; `onFrameSent` receives no data.
 *   - On rotation (Discord drops the socket and the client reconnects) we
 *     RE-ATTACH rather than reconnect ourselves: the same `page.on('websocket')`
 *     listener fires for the client's new socket, and we wire the new one up.
 *
 * Received-frame bytes can contain account metadata (READY lists your guilds and
 * user), so anything persisted downstream must stay out of git. Throwaway account.
 */

/** Params the client negotiated, parsed from the gateway URL — this drives the decoder. */
export interface GatewayParams {
  /** Gateway version, e.g. "9". */
  v: string | null;
  /** "json" (expected for the web client) or "etf". */
  encoding: string | null;
  /** "zlib-stream", "zstd-stream", or null when no transport compression. */
  compress: string | null;
}

export interface GatewayTapHandlers {
  /** A gateway socket became observable — the initial connect or a re-attach after rotation. */
  onOpen?: (info: { url: string; params: GatewayParams; attach: number }) => void;
  /** One raw RECEIVED frame (still compressed; the decoder at T2.1 turns it into JSON). */
  onFrame: (payload: Buffer) => void;
  /** The active gateway socket closed. The client will normally open a new one, triggering onOpen again. */
  onClose?: () => void;
  /**
   * The client SENT a frame. Count only — the payload is deliberately never
   * surfaced because IDENTIFY carries the account token.
   */
  onFrameSent?: () => void;
  /** Transport-level socket error (informational). */
  onError?: (message: string) => void;
}

export interface GatewayTap {
  /** Stop observing new sockets. Removes our listener; sends nothing to Discord. */
  detach(): void;
  /** Number of gateway sockets attached so far (1 initial + one per rotation). */
  readonly attachCount: number;
}

/**
 * The real gateway host is `gateway.discord.gg` (voice, remote-auth, and other
 * sockets the client opens are NOT the gateway and must be ignored). Exact-suffix
 * match so look-alike hosts can never slip through.
 */
export function isGatewayUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === "wss:" && /(^|\.)gateway\.discord\.gg$/i.test(u.hostname);
  } catch {
    return false;
  }
}

/** Parse `v`/`encoding`/`compress` off a gateway URL; all absent → nulls. */
export function parseGatewayParams(url: string): GatewayParams {
  let params: URLSearchParams;
  try {
    params = new URL(url).searchParams;
  } catch {
    return { v: null, encoding: null, compress: null };
  }
  return {
    v: params.get("v"),
    encoding: params.get("encoding"),
    compress: params.get("compress"),
  };
}

/**
 * Install the passive tap on `page`. Attach BEFORE the client connects (before
 * `page.goto`) — Playwright only reports sockets opened after the listener is
 * added, so we would miss an already-open gateway otherwise. Returns a handle to
 * stop observing.
 */
export function attachGatewayTap(page: Page, handlers: GatewayTapHandlers): GatewayTap {
  let attachCount = 0;

  const onWebSocket = (ws: PlaywrightWebSocket): void => {
    const url = ws.url();
    if (!isGatewayUrl(url)) return; // ignore voice / remote-auth / other sockets
    attachCount += 1;
    handlers.onOpen?.({ url, params: parseGatewayParams(url), attach: attachCount });

    ws.on("framereceived", (event) => {
      const { payload } = event;
      handlers.onFrame(typeof payload === "string" ? Buffer.from(payload, "utf8") : payload);
    });

    // Count only. We intentionally never read `event.payload` — a sent frame may
    // be the IDENTIFY op carrying the account token.
    ws.on("framesent", () => handlers.onFrameSent?.());

    ws.on("close", () => handlers.onClose?.());
    ws.on("socketerror", (message) => handlers.onError?.(String(message)));
  };

  page.on("websocket", onWebSocket);

  return {
    detach() {
      page.off("websocket", onWebSocket);
    },
    get attachCount() {
      return attachCount;
    },
  };
}
