/**
 * Channel-routing tests (spec: docs/superpowers/specs/2026-07-20-channel-routing-design.md).
 *
 * Dependency-free `node:test` — covers the pure `destinationFor()` helper (bot.mjs)
 * and `CHANNEL_ROUTES` parsing/validation (config.mjs). No discord.js, no network.
 * Named `*-test.mjs` so `node --test` collects it but the root vitest does not.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { destinationFor } from "./bot.mjs";
import { loadConfig } from "./config.mjs";

const A = "111111111111111111";
const B = "222222222222222222";
const C = "333333333333333333";
const DEST_A = "444444444444444444";
const DEST_B = "555555555555555555";
const FALLBACK = "999000111222333444";

// --- destinationFor(payload, config) ---------------------------------------

test("destinationFor: mapped source routes to its mapped destination", () => {
  const config = { channelRoutes: { [A]: DEST_A, [B]: DEST_B }, destChannelId: FALLBACK };
  assert.equal(destinationFor({ channelId: A }, config), DEST_A);
});

test("destinationFor: unmapped source falls back to DEST_CHANNEL_ID", () => {
  const config = { channelRoutes: { [A]: DEST_A }, destChannelId: FALLBACK };
  assert.equal(destinationFor({ channelId: C }, config), FALLBACK);
});

test("destinationFor: many-to-one — two sources sharing a destination both resolve to it", () => {
  const config = { channelRoutes: { [B]: DEST_B, [C]: DEST_B }, destChannelId: FALLBACK };
  assert.equal(destinationFor({ channelId: B }, config), DEST_B);
  assert.equal(destinationFor({ channelId: C }, config), DEST_B);
});

// --- CHANNEL_ROUTES parsing (via loadConfig) -------------------------------

const baseEnv = { RECEIVER_TOKEN: "rt", BOT_TOKEN: "bt", DEST_CHANNEL_ID: FALLBACK };

test("CHANNEL_ROUTES: valid JSON object parses into config.channelRoutes", () => {
  const cfg = loadConfig({ ...baseEnv, CHANNEL_ROUTES: JSON.stringify({ [A]: DEST_A, [B]: DEST_B }) });
  assert.deepEqual(cfg.channelRoutes, { [A]: DEST_A, [B]: DEST_B });
});

test("CHANNEL_ROUTES: absent or blank yields an empty map", () => {
  assert.deepEqual(loadConfig({ ...baseEnv }).channelRoutes, {});
  assert.deepEqual(loadConfig({ ...baseEnv, CHANNEL_ROUTES: "   " }).channelRoutes, {});
});

test("CHANNEL_ROUTES: invalid JSON throws", () => {
  assert.throws(() => loadConfig({ ...baseEnv, CHANNEL_ROUTES: "{not json" }), /CHANNEL_ROUTES/);
});

test("CHANNEL_ROUTES: a JSON array or non-object throws", () => {
  assert.throws(() => loadConfig({ ...baseEnv, CHANNEL_ROUTES: "[]" }), /CHANNEL_ROUTES/);
  assert.throws(() => loadConfig({ ...baseEnv, CHANNEL_ROUTES: '"5"' }), /CHANNEL_ROUTES/);
});

test("CHANNEL_ROUTES: a non-snowflake key or value throws", () => {
  assert.throws(() => loadConfig({ ...baseEnv, CHANNEL_ROUTES: JSON.stringify({ abc: DEST_A }) }), /CHANNEL_ROUTES/);
  assert.throws(() => loadConfig({ ...baseEnv, CHANNEL_ROUTES: JSON.stringify({ [A]: "not-a-snowflake" }) }), /CHANNEL_ROUTES/);
});
