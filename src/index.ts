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
import type { BrowserContext, Page } from "playwright";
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
/** How long to let Discord's client-side bounce to /login happen before judging login state. */
const LOGIN_REDIRECT_GRACE_MS = 5_000;
/** Retry the outbox on this cadence so buffered messages recover WITHOUT a restart. */
const OUTBOX_DRAIN_INTERVAL_MS = 60_000;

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

  // Self-healing outbox: the startup drain only runs once, so a receiver that comes
  // up mid-run would otherwise strand buffered messages until the next restart. The
  // Forwarder ignores overlapping drains, so this can't race a still-running pass.
  const drainTimer = setInterval(() => {
    void forwarder
      .drainOutbox()
      .then((drained) => {
        if (drained > 0) logger.info("drained buffered messages", { delivered: drained });
      })
      .catch((err) => logger.warn("outbox drain failed", { error: String(err) }));
  }, OUTBOX_DRAIN_INTERVAL_MS);
  drainTimer.unref();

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
      // Navigate FIRST. The tap is already listening, and nothing local may stand
      // between launch and observing: draining here parked the client on about:blank
      // for (retry ladder × outbox size) seconds whenever the receiver was down.
      try {
        await page.goto(DISCORD_APP_URL, { waitUntil: "domcontentloaded" });
      } catch (err) {
        // Surfaced, not swallowed — a failed navigation means we observe nothing.
        logger.warn("navigation to the Discord web client failed", { error: String(err) });
      }

      if (await isLoggedOut(page)) {
        logger.warn(
          "not logged in — log into your THROWAWAY account in the open window; observing begins once the client connects",
        );
      }

      // Re-deliver anything buffered by a previous run. Deliberately NOT awaited: a
      // down receiver must never delay observing the gateway. The trade-off is that
      // buffered messages may now interleave with live ones rather than strictly
      // preceding them — ordering is worth less than not missing traffic.
      void forwarder
        .drainOutbox()
        .then((drained) => {
          if (drained > 0)
            logger.info("drained buffered messages from a previous run", { delivered: drained });
        })
        .catch((err) => logger.warn("outbox drain failed", { error: String(err) }));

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
  clearInterval(drainTimer);
  logger.info("collector stopped", { seenTotal: seen.size });
}

/**
 * Whether the client landed on the login screen.
 *
 * Discord's bounce to /login is CLIENT-SIDE and happens after `domcontentloaded`, so
 * reading `page.url()` the instant navigation resolves reports a logged-out profile
 * as logged in — and the operator never learns why nothing is being observed. Wait
 * briefly for the redirect instead; no redirect within the grace period means we are
 * logged in and the gateway should be connecting.
 */
async function isLoggedOut(page: Page): Promise<boolean> {
  if (page.url().includes("/login")) return true;
  try {
    await page.waitForURL(/\/login/, { timeout: LOGIN_REDIRECT_GRACE_MS });
    return true;
  } catch {
    return false;
  }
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
