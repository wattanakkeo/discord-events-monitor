/**
 * M3 · T3.3 — Durable dedup of already-forwarded message ids.
 *
 * The gateway can redeliver a message (RESUME replays, reconnects) and edits share
 * an id with the original, so we must forward each message id at most once — even
 * across process restarts. This is an append-only text log of ids: one snowflake
 * per line, loaded into an in-memory Set on construction. Append-only means every
 * `add` is a single durable line and there is nothing to corrupt on a crash — a
 * torn last line just fails the non-empty filter on next load.
 *
 * One global log (not per-channel): dedup is by message id, which is unique across
 * all channels, so a single set is both correct and simpler. Ported from the
 * reference monitor store; no native deps.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

export class SeenStore {
  private readonly file: string;
  private readonly ids: Set<string>;

  /** Loads existing state from `${dataDir}/seen.log`, creating the dir if needed. */
  constructor(dataDir: string) {
    this.file = join(dataDir, "seen.log");
    mkdirSync(dirname(this.file), { recursive: true });
    this.ids = existsSync(this.file)
      ? new Set(
          readFileSync(this.file, "utf8")
            .split("\n")
            .map((line) => line.trim())
            .filter(Boolean),
        )
      : new Set();
  }

  has(id: string): boolean {
    return this.ids.has(id);
  }

  /** Record an id as seen; idempotent and persisted. Returns true if newly added. */
  add(id: string): boolean {
    if (this.ids.has(id)) return false;
    this.ids.add(id);
    appendFileSync(this.file, `${id}\n`);
    return true;
  }

  get size(): number {
    return this.ids.size;
  }
}
