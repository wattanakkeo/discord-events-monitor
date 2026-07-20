/**
 * M4 · T4.1 — HTTP receiver behavior tests.
 *
 * Dependency-free: uses the built-in `node:test` runner and a STUB `repost`, so it
 * runs with `node --test` alone — no real Discord, no discord.js. Named
 * `*.node-test.mjs` (not `*.test.ts`) so the ROOT vitest does not collect it.
 *
 * Covers the contract: 401 (missing/bad token), 400 (malformed JSON / missing
 * required fields), 405 (non-POST), 404 (wrong path), and 202 (valid → dispatched).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createReceiver } from "./receiver.mjs";

const TOKEN = "test-receiver-token";

// A quiet logger so test output isn't polluted by expected warn/error lines.
const silentLogger = { log() {}, warn() {}, error() {} };

const validPayload = {
  messageId: "111111111111111111",
  channelId: "222222222222222222",
  guildId: null,
  author: { id: "333", username: "alice", displayName: "Alice" },
  content: "hello world",
  timestamp: "2026-07-19T00:00:00.000Z",
  attachments: [],
  embeds: [],
  kind: "create",
};

/**
 * Spin up a receiver on an ephemeral port with a spying stub `repost`.
 * Returns the base URL, the array of received payloads, and a teardown fn.
 */
async function startServer() {
  const received = [];
  const repost = (payload) => {
    received.push(payload);
    return true;
  };
  const server = createReceiver(repost, {
    receiverToken: TOKEN,
    receiverPath: "/",
    logger: silentLogger,
  });
  server.listen(0);
  await once(server, "listening");
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  return {
    base,
    received,
    async close() {
      server.close();
      await once(server, "close");
    },
  };
}

/** Small helper to POST a raw string body with optional auth. */
function post(base, { body, token, headers } = {}) {
  const h = { "content-type": "application/json", ...(headers ?? {}) };
  if (token) h["authorization"] = `Bearer ${token}`;
  return fetch(base + "/", { method: "POST", headers: h, body });
}

test("valid POST with correct token → 202 and payload dispatched to repost", async () => {
  const srv = await startServer();
  try {
    const res = await post(srv.base, { body: JSON.stringify(validPayload), token: TOKEN });
    assert.equal(res.status, 202);
    const json = await res.json();
    assert.deepEqual(json, { ok: true });
    // repost is called synchronously in the same tick here; give the microtask a beat.
    await new Promise((r) => setImmediate(r));
    assert.equal(srv.received.length, 1);
    assert.equal(srv.received[0].messageId, validPayload.messageId);
  } finally {
    await srv.close();
  }
});

test("missing Authorization header → 401", async () => {
  const srv = await startServer();
  try {
    const res = await post(srv.base, { body: JSON.stringify(validPayload) });
    assert.equal(res.status, 401);
    assert.equal(srv.received.length, 0);
  } finally {
    await srv.close();
  }
});

test("wrong bearer token → 401", async () => {
  const srv = await startServer();
  try {
    const res = await post(srv.base, { body: JSON.stringify(validPayload), token: "nope" });
    assert.equal(res.status, 401);
    assert.equal(srv.received.length, 0);
  } finally {
    await srv.close();
  }
});

test("malformed JSON body → 400", async () => {
  const srv = await startServer();
  try {
    const res = await post(srv.base, { body: "{not json", token: TOKEN });
    assert.equal(res.status, 400);
    assert.equal(srv.received.length, 0);
  } finally {
    await srv.close();
  }
});

test("valid JSON but missing required fields → 400", async () => {
  const srv = await startServer();
  try {
    const res = await post(srv.base, {
      body: JSON.stringify({ author: { id: "1" }, content: "hi" }),
      token: TOKEN,
    });
    assert.equal(res.status, 400);
    assert.equal(srv.received.length, 0);
  } finally {
    await srv.close();
  }
});

test("missing channelId only → 400", async () => {
  const srv = await startServer();
  try {
    const { channelId, ...withoutChannel } = validPayload;
    void channelId;
    const res = await post(srv.base, { body: JSON.stringify(withoutChannel), token: TOKEN });
    assert.equal(res.status, 400);
    assert.equal(srv.received.length, 0);
  } finally {
    await srv.close();
  }
});

test("non-POST method (GET) → 405 with Allow header", async () => {
  const srv = await startServer();
  try {
    const res = await fetch(srv.base + "/", { method: "GET" });
    assert.equal(res.status, 405);
    assert.equal(res.headers.get("allow"), "POST");
  } finally {
    await srv.close();
  }
});

test("PUT method → 405", async () => {
  const srv = await startServer();
  try {
    const res = await fetch(srv.base + "/", {
      method: "PUT",
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    assert.equal(res.status, 405);
  } finally {
    await srv.close();
  }
});

test("wrong path → 404", async () => {
  const srv = await startServer();
  try {
    const res = await fetch(srv.base + "/other", {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify(validPayload),
    });
    assert.equal(res.status, 404);
    assert.equal(srv.received.length, 0);
  } finally {
    await srv.close();
  }
});
