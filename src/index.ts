/**
 * M5 — Collector entrypoint (ban-risk / Fable-owned).
 *
 * This is the one file that decides HOW the collector connects to and behaves on
 * Discord, so it is the most account-safety-critical code in the project. Its whole
 * job is to launch the persistent logged-in session, open the normal Discord web
 * client, and PASSIVELY tap the gateway socket the client itself opens — then hand
 * received frames to the local pipeline. It does exactly one Discord-facing action,
 * `page.goto` to the web client (what any user's browser does), and nothing else:
 *   - no second WebSocket, no `ws.send`, no REST with the account token,
 *   - no typing/reactions/read-receipts,
 *   - human-paced startup + jittered restart spacing so the cadence never looks like a bot.
 * Everything downstream (decode/filter/forward) is local and lives in `pipeline.ts`.
 *
 * Lifecycle: pace → launch → navigate → attach tap (auto re-attaches on rotation) →
 * run until the context closes or shutdown is requested → relaunch (paced) unless
 * stopping. A SIGINT/SIGTERM or a STOP sentinel shuts down gracefully; a PAUSE
 * sentinel gates forwarding without disconnecting.
 */
import { join } from "node:path";
import type { BrowserContext } from "playwright";
import { launchSession } from "./browser/session";
import { attachGatewayTap } from "./gateway/tap";
import { createForwardingHandlers } from "./pipeline";
import { loadConfig } from "./config";
import { createLogger } from "./logger";
import { SeenStore } from "./store/seen";
import { Forwarder } from "./forward";
import { KillSwitch } from "./killswitch";
import { paceStartup, RestartPacer } from "./startup";

/** The normal Discord web client. Loading this is the only thing we ask of Discord. */
const DISCORD_APP_URL = "https://discord.com/channels/@me";
const KILL_SWITCH_POLL_MS = 2_000;

async function main(): Promise<void> {
  const cfg = loadConfig();
  const logger = createLogger(join(cfg.dataDir, "audit.jsonl"));
  const seen = new SeenStore(cfg.dataDir);
  const forwarder = new Forwarder(cfg);
  // Operator brake: drop a PAUSE/STOP file in the working directory to pause/stop.
  const killSwitch = new KillSwitch(process.cwd());
  const restartPacer = new RestartPacer();

  let shuttingDown = false;
  let paused = false;

  logger.info("collector starting — read-only; taps the client's existing gateway socket only", {
    channels: cfg.watchChannelIds.length,
    guildScoped: cfg.watchGuildIds.length > 0,
    forwardUrl: cfg.forwardUrl,
  });

  const requestShutdown = (reason: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info("shutdown requested", { reason });
  };
  process.on("SIGINT", () => requestShutdown("SIGINT"));
  process.on("SIGTERM", () => requestShutdown("SIGTERM"));

  const killTimer = setInterval(() => {
    const state = killSwitch.check();
    if (state.stopped) requestShutdown("STOP sentinel");
    if (state.paused !== paused) {
      paused = state.paused;
      logger.info(paused ? "PAUSE sentinel present — forwarding paused" : "PAUSE cleared — forwarding resumed");
    }
  }, KILL_SWITCH_POLL_MS);
  killTimer.unref();

  // Human settle pause before the very first navigation, so we don't connect the
  // instant the process launches.
  await paceStartup();

  // Supervise loop. The tap re-attaches to rotated sockets on its own, so this loop
  // only recovers from a full session/browser failure — paced to avoid crash-loop churn.
  while (!shuttingDown) {
    await restartPacer.waitBeforeStart();
    const context = await launchSession(cfg.profileDir);
    const page = context.pages()[0] ?? (await context.newPage());
    const handlers = createForwardingHandlers({
      cfg,
      seen,
      sink: forwarder,
      logger,
      isPaused: () => paused,
    });
    const tap = attachGatewayTap(page, handlers);

    try {
      // Re-deliver anything buffered by a previous run before new traffic arrives.
      const drained = await forwarder.drainOutbox();
      if (drained > 0) logger.info("drained buffered messages from a previous run", { delivered: drained });

      await page.goto(DISCORD_APP_URL, { waitUntil: "domcontentloaded" }).catch(() => undefined);
      if (page.url().includes("/login")) {
        logger.warn(
          "not logged in — log into your THROWAWAY account in the open window; observing begins once the client connects",
        );
      }

      await runUntilClosed(context, () => shuttingDown);
    } catch (err) {
      logger.error("session error", { error: String(err) });
    } finally {
      tap.detach();
      await context.close().catch(() => undefined);
    }

    if (!shuttingDown) logger.warn("session ended unexpectedly — relaunching (paced)");
  }

  clearInterval(killTimer);
  logger.info("collector stopped", { seenTotal: seen.size });
}

/**
 * Resolve when the browser context closes (crash / manual close) or a shutdown has
 * been requested — whichever comes first. Polling the predicate keeps the loop
 * responsive to SIGINT/STOP without racing the context's own close event.
 */
function runUntilClosed(context: BrowserContext, isShuttingDown: () => boolean): Promise<void> {
  return new Promise<void>((resolve) => {
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      clearInterval(timer);
      context.off("close", finish);
      resolve();
    };
    context.on("close", finish);
    const timer = setInterval(() => {
      if (isShuttingDown()) finish();
    }, 250);
    timer.unref();
    if (isShuttingDown()) finish();
  });
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
