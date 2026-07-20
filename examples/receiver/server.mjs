#!/usr/bin/env node
/**
 * M4 — Entrypoint: wire the repost bot (T4.2) to the HTTP receiver (T4.1).
 *
 * Startup order matters: we log the bot in FIRST and wait for it to be ready, then
 * start the HTTP listener. That guarantees the receiver only accepts payloads once
 * the bot can actually post them — exactly the "accept only after the bot is ready"
 * requirement.
 */
import { loadConfig } from "./config.mjs";
import { createBot } from "./bot.mjs";
import { createReceiver } from "./receiver.mjs";

async function main() {
  const config = loadConfig();

  const bot = createBot(config);
  console.log("[server] logging bot in…");
  await bot.login(); // resolves once the client is ready (or rejects on a bad token)

  const server = createReceiver((payload) => bot.repost(payload), config);
  server.listen(config.port, () => {
    console.log(
      `[server] receiver listening on http://localhost:${config.port}${config.receiverPath}`,
    );
  });

  // Graceful shutdown: stop accepting, then tear the bot down.
  const shutdown = async (signal) => {
    console.log(`[server] ${signal} received, shutting down…`);
    server.close();
    await bot.destroy();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((err) => {
  console.error("[server] fatal:", err);
  process.exit(1);
});
