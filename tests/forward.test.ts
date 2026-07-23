import { mkdtempSync, rmSync, readFileSync, existsSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { Forwarder, buildPayload } from "../src/forward";
import { loadConfig } from "../src/config";
import type { Config } from "../src/config";
import type { ForwardMessage } from "../src/gateway/events";

/**
 * T3.4 — Forwarding. All timing is injected (a no-op `sleep`) and the network is a
 * fake `fetch`, so these run instantly and deterministically: no real sleeps, no
 * real sockets. Covers payload shape, retry-then-succeed, the outbox fallback on
 * total failure, and drainOutbox re-delivery.
 */
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "forward-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const config = (): Config =>
  loadConfig({
    WATCH_CHANNEL_IDS: "111",
    FORWARD_URL: "https://example.test/collect",
    FORWARD_TOKEN: "secret",
    DATA_DIR: dir,
  });

const msg = (over: Partial<ForwardMessage> = {}): ForwardMessage => ({
  messageId: "m1",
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

const noSleep = () => Promise.resolve();
const ok = () => new Response(null, { status: 200 });
const fail = () => new Response(null, { status: 503 });
const outboxPath = () => join(dir, "outbox.jsonl");

/** A fetch spy that always resolves with `res`, typed so call args are inspectable. */
const fetchSpy = (res: () => Response) =>
  vi.fn<typeof fetch>(() => Promise.resolve(res()));

describe("buildPayload", () => {
  it("projects a ForwardMessage 1:1 into the POST body (incl. kind)", () => {
    expect(buildPayload(msg())).toEqual({
      messageId: "m1",
      channelId: "111",
      guildId: "900",
      author: { id: "1", username: "picksbot", displayName: "Picks Bot" },
      content: "LeBron over 25.5",
      timestamp: "2026-07-19T10:00:00.000Z",
      attachments: [],
      embeds: [],
      kind: "create",
    });
  });
});

describe("Forwarder.forward", () => {
  it("POSTs to FORWARD_URL with bearer auth and the JSON payload", async () => {
    const fetchMock = fetchSpy(ok);
    const fwd = new Forwarder(config(), { fetch: fetchMock, sleep: noSleep });

    expect(await fwd.forward(msg())).toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://example.test/collect");
    expect(init?.method).toBe("POST");
    const headers = init?.headers as Record<string, string>;
    expect(headers.authorization).toBe("Bearer secret");
    expect(headers["content-type"]).toBe("application/json");
    expect(JSON.parse(init?.body as string)).toEqual(buildPayload(msg()));
    expect(existsSync(outboxPath())).toBe(false); // nothing buffered on success
  });

  it("retries on failure then succeeds without buffering", async () => {
    // Fail twice (network throw + 503), then succeed.
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(new Error("ECONNREFUSED"))
      .mockResolvedValueOnce(fail())
      .mockResolvedValueOnce(ok());
    const fwd = new Forwarder(config(), { fetch: fetchMock, sleep: noSleep, maxRetries: 5 });

    expect(await fwd.forward(msg())).toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(existsSync(outboxPath())).toBe(false);
  });

  it("buffers to outbox after exhausting retries", async () => {
    const fetchMock = fetchSpy(fail);
    const fwd = new Forwarder(config(), { fetch: fetchMock, sleep: noSleep, maxRetries: 2 });

    expect(await fwd.forward(msg({ messageId: "buffered" }))).toEqual({ ok: false, reason: "HTTP 503" });
    expect(fetchMock).toHaveBeenCalledTimes(3); // 1 initial + 2 retries

    const lines = readFileSync(outboxPath(), "utf8").trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({ messageId: "buffered" });
  });

  it("reports the transport error code (ECONNREFUSED) as the failure reason", async () => {
    // Simulate the real symptom: undici wraps the useful bit in `cause.code`.
    const connRefused = Object.assign(new TypeError("fetch failed"), {
      cause: { code: "ECONNREFUSED", message: "connect ECONNREFUSED 127.0.0.1:8787" },
    });
    const fetchMock = vi.fn<typeof fetch>().mockRejectedValue(connRefused);
    const fwd = new Forwarder(config(), { fetch: fetchMock, sleep: noSleep, maxRetries: 0 });

    expect(await fwd.forward(msg())).toEqual({ ok: false, reason: "ECONNREFUSED" });
  });
});

describe("Forwarder.drainOutbox", () => {
  it("re-delivers buffered payloads and clears the delivered ones", async () => {
    // First forward fails and buffers.
    const failing = fetchSpy(fail);
    const fwd = new Forwarder(config(), { fetch: failing, sleep: noSleep, maxRetries: 1 });
    await fwd.forward(msg({ messageId: "a" }));
    await fwd.forward(msg({ messageId: "b" }));
    expect(readFileSync(outboxPath(), "utf8").trim().split("\n")).toHaveLength(2);

    // Now the server is back — drain delivers everything and empties the file.
    const succeeding = fetchSpy(ok);
    const drainer = new Forwarder(config(), { fetch: succeeding, sleep: noSleep });
    expect(await drainer.drainOutbox()).toBe(2);
    expect(succeeding).toHaveBeenCalledTimes(2);
    expect(readFileSync(outboxPath(), "utf8")).toBe("");
  });

  it("keeps still-failing payloads buffered after a drain", async () => {
    const failing = fetchSpy(fail);
    const fwd = new Forwarder(config(), { fetch: failing, sleep: noSleep, maxRetries: 0 });
    await fwd.forward(msg({ messageId: "stuck" }));

    // Drain still can't reach the server: the payload stays for next time.
    const stillFailing = fetchSpy(fail);
    const drainer = new Forwarder(config(), { fetch: stillFailing, sleep: noSleep, maxRetries: 0 });
    expect(await drainer.drainOutbox()).toBe(0);
    const lines = readFileSync(outboxPath(), "utf8").trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({ messageId: "stuck" });
  });

  it("returns 0 when there is no outbox file", async () => {
    const fwd = new Forwarder(config(), { fetch: fetchSpy(ok), sleep: noSleep });
    expect(await fwd.drainOutbox()).toBe(0);
  });

  // The entrypoint no longer awaits drainOutbox, so a drain overlaps live traffic:
  // `forward()` appends to the very file the drain is about to rewrite.
  it("preserves payloads a live forward appends mid-drain", async () => {
    const failing = fetchSpy(fail);
    const fwd = new Forwarder(config(), { fetch: failing, sleep: noSleep, maxRetries: 0 });
    await fwd.forward(msg({ messageId: "a" }));
    await fwd.forward(msg({ messageId: "b" }));

    // Buffer a live message partway through the drain, exactly as forward() would.
    let calls = 0;
    const duringDrain = vi.fn<typeof fetch>(() => {
      calls += 1;
      if (calls === 1) {
        appendFileSync(outboxPath(), `${JSON.stringify(buildPayload(msg({ messageId: "live" })))}\n`);
      }
      return Promise.resolve(ok());
    });

    const drainer = new Forwarder(config(), { fetch: duringDrain, sleep: noSleep });
    expect(await drainer.drainOutbox()).toBe(2); // only the two it snapshotted

    // "a"/"b" delivered and dropped; "live" must survive the rewrite, not be erased.
    const lines = readFileSync(outboxPath(), "utf8").trim().split("\n").filter(Boolean);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({ messageId: "live" });
  });

  it("ignores a second drain while one is already in flight", async () => {
    const failing = fetchSpy(fail);
    const fwd = new Forwarder(config(), { fetch: failing, sleep: noSleep, maxRetries: 0 });
    await fwd.forward(msg({ messageId: "a" }));

    let reentrant: number | undefined;
    const drainer: Forwarder = new Forwarder(config(), {
      sleep: noSleep,
      fetch: vi.fn<typeof fetch>(async () => {
        // An overlapping drain must be a no-op rather than re-sending the payload.
        reentrant ??= await drainer.drainOutbox();
        return ok();
      }),
    });

    expect(await drainer.drainOutbox()).toBe(1);
    expect(reentrant).toBe(0);
  });
});
