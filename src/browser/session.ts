import { mkdirSync } from "node:fs";
import { chromium, type BrowserContext, type Page } from "playwright";

/**
 * One persistent, headed browser context — our ONLY link to Discord.
 * Persisting the profile keeps the login (and 2FA) across restarts; the tool
 * never stores any password itself.
 *
 * SAFETY (ban-risk / Fable-owned). The whole low-risk premise is that we behave
 * exactly like a normal logged-in web client and never act on Discord:
 *   - we passively OBSERVE the gateway WebSocket the client opens (see the spike)
 *     and never open a second connection or call Discord's REST with the token;
 *   - the flags below only soften the most obvious automation fingerprint and
 *     stop Chromium from throttling the tab when it is not focused, so the client
 *     keeps receiving gateway pushes normally. They transmit nothing to Discord.
 */
export async function launchSession(userDataDir: string): Promise<BrowserContext> {
  mkdirSync(userDataDir, { recursive: true });
  const context = await chromium.launchPersistentContext(userDataDir, {
    headless: false,
    viewport: null,
    args: [
      "--disable-blink-features=AutomationControlled",
      // Keep the tab fully live when unfocused/backgrounded so gateway frames
      // keep flowing (WebSocket delivery itself is not timer-throttled, but the
      // renderer can be de-prioritized — these disable that).
      "--disable-background-timer-throttling",
      "--disable-backgrounding-occluded-windows",
      "--disable-renderer-backgrounding",
    ],
  });
  // tsx/esbuild injects a `__name` helper into functions passed to page.evaluate;
  // that helper is undefined in the browser, so define an identity shim first.
  await context.addInitScript({
    content: "globalThis.__name = globalThis.__name || function (t) { return t; };",
  });
  return context;
}

/**
 * Best-effort Discord login check: hitting the app while logged out redirects
 * to `/login`. Reliable enough for a persistence smoke test.
 */
export async function isDiscordLoggedIn(page: Page): Promise<boolean> {
  await page.goto("https://discord.com/channels/@me", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(1500);
  return !page.url().includes("/login");
}
