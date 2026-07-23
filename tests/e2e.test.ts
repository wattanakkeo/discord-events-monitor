import { mkdtempSync, rmSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, it, expect } from "vitest";
// The REAL collector delivery path…
import { Forwarder } from "../src/forward";
import { loadConfig } from "../src/config";
import type { Config } from "../src/config";
import type { ForwardMessage } from "../src/gateway/events";
// …talking to the REAL receiver + routing over a real loopback socket.
import { createReceiver, type ReceiverPayload } from "../examples/receiver/receiver.mjs";
import { destinationFor } from "../examples/receiver/bot.mjs";

/**
 * End-to-end integration across the collector↔receiver boundary — the seam every
 * other suite stubs. A real `Forwarder` POSTs over TCP to a real `createReceiver`,
 * whose `repost` resolves the destination with the real `destinationFor`. This is
 * the path that failed in production (receiver down → ECONNREFUSED → outbox), so it
 * gets an actual socket, not a fake `fetch`.
 */
const TOKEN = "e2e-shared-token";
const silentLogger = { log() {}, warn() {}, error() {} };
const noSleep = (): Promise<void> => Promise.resolve();

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "e2e-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** Each accepted payload, paired with the destination the router chose for it. */
interface Received {
  payload: ReceiverPayload;
  dest: string;
}

/** Spin up the real receiver on an ephemeral port; `repost` runs the real router. */
async function startReceiver(channelRoutes: Record<string, string>, destChannelId: string) {
  const received: Received[] = [];
  const repost = (payload: ReceiverPayload): boolean => {
    received.push({ payload, dest: destinationFor(payload, { channelRoutes, destChannelId }) });
    return true;
  };
  const server = createReceiver(repost, { receiverToken: TOKEN, receiverPath: "/", logger: silentLogger });
  server.listen(0);
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    received,
    async close() {
      server.close();
      await once(server, "close");
    },
  };
}

/** Bind an ephemeral port then release it, yielding a URL that will refuse connections. */
async function closedPortUrl(): Promise<string> {
  const probe = createServer();
  probe.listen(0);
  await once(probe, "listening");
  const { port } = probe.address() as AddressInfo;
  probe.close();
  await once(probe, "close");
  return `http://127.0.0.1:${port}`;
}

/** A collector Config pointing at `url` with the given bearer token. */
const collectorConfig = (url: string, token = TOKEN): Config =>
  loadConfig({ WATCH_CHANNEL_IDS: "111", FORWARD_URL: url, FORWARD_TOKEN: token, DATA_DIR: dir });

const msg = (over: Partial<ForwardMessage> = {}): ForwardMessage => ({
  messageId: "1000",
  channelId: "111",
  guildId: "900",
  author: { id: "1", username: "picksbot", displayName: "Picks Bot" },
  content: "LeBron over 25.5",
  timestamp: "2026-07-19T10:00:00.000Z",
  attachments: [],
  embeds: [],
  kind: "create",
  ...over,
});
const outboxPath = (): string => join(dir, "outbox.jsonl");

describe("e2e: collector Forwarder ↔ receiver", () => {
  it("delivers a message over a real socket and routes it to the mapped channel", async () => {
    const rx = await startReceiver({ "111": "dest-mapped" }, "dest-fallback");
    try {
      const fwd = new Forwarder(collectorConfig(rx.url), { sleep: noSleep });
      const result = await fwd.forward(msg({ messageId: "m-routed", content: "hi" }));

      expect(result).toEqual({ ok: true });
      expect(rx.received).toHaveLength(1);
      expect(rx.received[0]!.payload).toMatchObject({ messageId: "m-routed", channelId: "111", content: "hi" });
      // The CHANNEL_ROUTES fix: a watched source resolves to its mapped destination.
      expect(rx.received[0]!.dest).toBe("dest-mapped");
      expect(existsSync(outboxPath())).toBe(false); // nothing buffered on success
    } finally {
      await rx.close();
    }
  });

  it("falls back to DEST_CHANNEL_ID for an unmapped source channel", async () => {
    const rx = await startReceiver({ "111": "dest-mapped" }, "dest-fallback");
    try {
      const fwd = new Forwarder(collectorConfig(rx.url), { sleep: noSleep });
      // A channel with no route entry — but the collector still forwards it.
      await fwd.forward(msg({ channelId: "999", messageId: "m-unmapped" }));
      expect(rx.received[0]!.dest).toBe("dest-fallback");
    } finally {
      await rx.close();
    }
  });

  it("buffers to the outbox when the receiver rejects the token (real 401)", async () => {
    const rx = await startReceiver({}, "dest-fallback");
    try {
      // Collector presents the WRONG token → receiver answers 401 over the wire.
      const fwd = new Forwarder(collectorConfig(rx.url, "wrong-token"), { sleep: noSleep, maxRetries: 0 });
      const result = await fwd.forward(msg({ messageId: "m-401" }));

      expect(result).toEqual({ ok: false, reason: "HTTP 401" });
      expect(rx.received).toHaveLength(0); // never dispatched
      const lines = readFileSync(outboxPath(), "utf8").trim().split("\n");
      expect(JSON.parse(lines[0]!)).toMatchObject({ messageId: "m-401" });
    } finally {
      await rx.close();
    }
  });

  it("recovers a buffered message once the receiver comes up (full outbox path)", async () => {
    // 1) Receiver DOWN: point at a real but closed port → ECONNREFUSED → buffer.
    const down = new Forwarder(collectorConfig(await closedPortUrl()), { sleep: noSleep, maxRetries: 0 });
    const buffered = await down.forward(msg({ messageId: "m-recover" }));
    expect(buffered.ok).toBe(false);
    expect(buffered.reason).toBe("ECONNREFUSED"); // the exact production symptom
    expect(readFileSync(outboxPath(), "utf8").trim().split("\n")).toHaveLength(1);

    // 2) Receiver UP: a Forwarder on the same dataDir drains the outbox to it.
    const rx = await startReceiver({ "111": "dest-mapped" }, "dest-fallback");
    try {
      const up = new Forwarder(collectorConfig(rx.url), { sleep: noSleep });
      expect(await up.drainOutbox()).toBe(1);
      expect(rx.received[0]!.payload).toMatchObject({ messageId: "m-recover" });
      expect(rx.received[0]!.dest).toBe("dest-mapped");
      expect(readFileSync(outboxPath(), "utf8")).toBe(""); // outbox emptied
    } finally {
      await rx.close();
    }
  });
});
