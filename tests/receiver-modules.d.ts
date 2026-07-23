/**
 * Ambient types for the reference receiver's JS modules, used only by the e2e test.
 *
 * `examples/` is deliberately outside the collector's tsconfig (the receiver is a
 * standalone, TS-free reference), so importing its `.mjs` files would otherwise be
 * implicit `any`. These declare just the surface the e2e test touches. Wildcard
 * specifiers match the relative import path from tests/.
 */
declare module "*/receiver.mjs" {
  import type { Server } from "node:http";

  /** The JSON body the collector POSTs; the receiver hands it to `repost` verbatim. */
  export interface ReceiverPayload {
    messageId: string;
    channelId: string;
    content: string;
    [key: string]: unknown;
  }

  export function createReceiver(
    repost: (payload: ReceiverPayload) => boolean | Promise<boolean>,
    config: {
      receiverToken: string;
      receiverPath?: string;
      logger?: { log(...a: unknown[]): void; warn(...a: unknown[]): void; error(...a: unknown[]): void };
    },
  ): Server;
}

declare module "*/bot.mjs" {
  export function destinationFor(
    payload: { channelId: string },
    config: { channelRoutes: Record<string, string>; destChannelId: string },
  ): string;
}
