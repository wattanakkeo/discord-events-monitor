/**
 * M5 · T5.1 — Structured logging with an optional durable audit trail.
 *
 * Console output goes to stdout (debug/info) and stderr (warn/error), each line
 * prefixed with an ISO timestamp and a level icon, so operators can eyeball the
 * collector's activity.
 *
 * When `auditFile` is set, every line is ALSO appended as JSONL — the audit trail
 * is an account-safety requirement: a durable, replayable record proving the
 * collector only ever OBSERVED and FORWARDED messages and never acted on Discord
 * (no sends, no REST, no self-bot moves). If an account is ever questioned, this
 * file is the evidence of read-only behaviour.
 *
 * The clock is injectable (`now`, defaulting to `() => new Date().toISOString()`)
 * so tests can assert exact, deterministic output without mocking global Date.
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface Logger {
  debug(msg: string, meta?: Record<string, unknown>): void;
  info(msg: string, meta?: Record<string, unknown>): void;
  warn(msg: string, meta?: Record<string, unknown>): void;
  error(msg: string, meta?: Record<string, unknown>): void;
}

const ICON: Record<LogLevel, string> = { debug: "·", info: "▸", warn: "!", error: "✖" };

/** Injectable seam so tests get deterministic timestamps. Defaults to the wall clock. */
export interface LoggerDeps {
  /** Returns the timestamp string for a log line. Defaults to `new Date().toISOString()`. */
  now?: () => string;
}

/**
 * Console logger that also appends a JSONL audit line when `auditFile` is set.
 * Each audit line is `{ time, level, msg, ...meta }`, one JSON object per line.
 */
export function createLogger(auditFile?: string, deps: LoggerDeps = {}): Logger {
  if (auditFile) mkdirSync(dirname(auditFile), { recursive: true });
  const now = deps.now ?? (() => new Date().toISOString());

  const write = (level: LogLevel, msg: string, meta?: Record<string, unknown>): void => {
    const time = now();
    const suffix = meta ? ` ${JSON.stringify(meta)}` : "";
    const stream = level === "warn" || level === "error" ? process.stderr : process.stdout;
    stream.write(`${time} ${ICON[level]} ${msg}${suffix}\n`);
    if (auditFile) appendFileSync(auditFile, `${JSON.stringify({ time, level, msg, ...meta })}\n`);
  };

  return {
    debug: (msg, meta) => write("debug", msg, meta),
    info: (msg, meta) => write("info", msg, meta),
    warn: (msg, meta) => write("warn", msg, meta),
    error: (msg, meta) => write("error", msg, meta),
  };
}
