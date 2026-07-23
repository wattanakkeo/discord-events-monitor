/**
 * M5 — The local message pipeline that turns tapped frames into forwarded messages.
 *
 * This is the read-only heart of the collector, kept separate from the Playwright
 * lifecycle (`index.ts`) so it can be unit-tested without a browser. For each raw
 * frame the tap hands us we: decode (per-connection zlib-stream) → parse the gateway
 * envelope → extract a MESSAGE_CREATE → apply the channel/guild filter → dedup by
 * snowflake → POST to the USER'S server. Nothing here touches Discord: the only
 * inputs are already-received bytes, and the only output is an outbound POST to the
 * user's own endpoint (via the injected sink).
 *
 * Ordering & safety: frames are processed through a single serialized tail so decode
 * order is preserved and the dedup gate is race-free even though the tap fires
 * `onFrame` without awaiting. The actual network send is fire-and-forget (the sink
 * owns retry + the durable outbox), so a slow/failing server never stalls decoding.
 */
import { ZlibStreamDecoder } from "./gateway/decode";
import { parseGatewayPayload, extractMessage } from "./gateway/events";
import { shouldForward } from "./filter";
import type { ForwardMessage } from "./gateway/events";
import type { GatewayTapHandlers, GatewayParams } from "./gateway/tap";
import type { Config } from "./config";
import type { Logger } from "./logger";

/** Durable dedup seam (satisfied by SeenStore). */
export interface Dedup {
  add(id: string): boolean;
}

/** Outbound delivery seam (satisfied by Forwarder). `reason` names the failure when `ok` is false. */
export interface MessageSink {
  forward(msg: ForwardMessage): Promise<{ ok: boolean; reason?: string }>;
}

/** Per-connection decoder seam (satisfied by ZlibStreamDecoder). */
export interface FrameDecoder {
  push(frame: Buffer): Promise<string | null>;
  close(): void;
}

export interface PipelineDeps {
  cfg: Config;
  seen: Dedup;
  sink: MessageSink;
  logger: Logger;
  /** When true, messages are dropped rather than forwarded (PAUSE kill-switch). */
  isPaused: () => boolean;
  /** Fresh decoder per gateway connection; overridable in tests. Defaults to ZlibStreamDecoder. */
  makeDecoder?: () => FrameDecoder;
}

/** Tap handlers plus a test seam that resolves once all queued frames have been processed. */
export type ForwardingHandlers = GatewayTapHandlers & { whenIdle: () => Promise<void> };

/** Only `json` encoding + `zlib-stream` (or no) compression are decodable here (see SPIKE.md). */
function transportSupported(params: GatewayParams): boolean {
  const encodingOk = params.encoding === null || params.encoding === "json";
  const compressOk = params.compress === null || params.compress === "zlib-stream";
  return encodingOk && compressOk;
}

/**
 * Build the tap handlers that decode + forward. Each gateway connection (initial or a
 * post-rotation re-attach) gets a fresh decoder because zlib-stream state is
 * per-connection. Returns the handlers augmented with `whenIdle()` for tests.
 */
export function createForwardingHandlers(deps: PipelineDeps): ForwardingHandlers {
  const makeDecoder = deps.makeDecoder ?? ((): FrameDecoder => new ZlibStreamDecoder());
  let decoder = makeDecoder();
  let supported = true;
  // Single serialized chain: preserves decode order and makes the dedup gate race-free.
  let tail: Promise<void> = Promise.resolve();

  const onOpen = (info: { url: string; params: GatewayParams; attach: number }): void => {
    // A rotated connection resets the compression context — start a clean decoder.
    decoder.close();
    decoder = makeDecoder();
    supported = transportSupported(info.params);
    if (supported) {
      deps.logger.info("gateway connected (observing)", { attach: info.attach, compress: info.params.compress });
    } else {
      deps.logger.warn("gateway negotiated an unsupported transport; not decoding this connection", {
        encoding: info.params.encoding,
        compress: info.params.compress,
        attach: info.attach,
      });
    }
  };

  const onFrame = (payload: Buffer): void => {
    if (!supported) return;
    const active = decoder; // bind to the connection this frame arrived on
    tail = tail
      .then(() => processFrame(payload, active, deps))
      .catch((err: unknown) => deps.logger.error("frame pipeline error", { error: String(err) }));
  };

  return {
    onOpen,
    onFrame,
    onClose: () => deps.logger.info("gateway socket closed (client will reconnect; we re-attach)"),
    onError: (message) => deps.logger.warn("gateway socket error", { message }),
    whenIdle: () => tail,
  };
}

/** Decode one frame and, if it completes a forwardable message, dedup + hand it to the sink. */
async function processFrame(payload: Buffer, decoder: FrameDecoder, deps: PipelineDeps): Promise<void> {
  const json = await decoder.push(payload);
  if (json === null) return; // frame did not complete a message yet

  const envelope = parseGatewayPayload(json);
  if (envelope === null) return;

  const msg = extractMessage(envelope, { includeUpdates: deps.cfg.includeUpdates });
  if (msg === null) return; // not a message dispatch we forward

  if (!shouldForward(msg, deps.cfg)) return; // wrong channel/guild
  if (deps.isPaused()) {
    deps.logger.debug("paused — dropping message", { messageId: msg.messageId });
    return;
  }
  if (!deps.seen.add(msg.messageId)) return; // already forwarded (redelivery/edit)

  // Fire-and-forget: the sink retries and buffers to its outbox; don't block decoding.
  void deps.sink
    .forward(msg)
    .then((result) =>
      result.ok
        ? deps.logger.info("forwarded", { channelId: msg.channelId, messageId: msg.messageId })
        : deps.logger.warn("forward failed — buffered to outbox", {
            channelId: msg.channelId,
            messageId: msg.messageId,
            // e.g. "ECONNREFUSED" (receiver down) or "HTTP 401" (token mismatch).
            reason: result.reason,
          }),
    )
    .catch((err: unknown) => deps.logger.error("forward threw", { error: String(err), messageId: msg.messageId }));
}
