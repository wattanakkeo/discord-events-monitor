import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { createLogger } from "../src/logger";
import type { LogLevel } from "../src/logger";

/**
 * T5.1 — Logging. The clock is injected so timestamps are deterministic; stdout and
 * stderr writes are captured with spies so no real console noise leaks. Covers line
 * formatting per level, warn/error routing to stderr, and the JSONL audit trail
 * parsing back to `{ time, level, msg, ...meta }`. Temp audit files are cleaned up.
 */
const FIXED = "2026-07-19T10:00:00.000Z";
const now = () => FIXED;

let dir: string;
let outSpy: ReturnType<typeof spyWrite>;
let errSpy: ReturnType<typeof spyWrite>;

/** Spy on a stream's `write`, swallowing output and returning true to match its signature. */
const spyWrite = (stream: NodeJS.WriteStream) =>
  vi.spyOn(stream, "write").mockImplementation(() => true);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "logger-"));
  outSpy = spyWrite(process.stdout);
  errSpy = spyWrite(process.stderr);
});

afterEach(() => {
  outSpy.mockRestore();
  errSpy.mockRestore();
  rmSync(dir, { recursive: true, force: true });
});

const ICON: Record<LogLevel, string> = { debug: "·", info: "▸", warn: "!", error: "✖" };

describe("createLogger console output", () => {
  it.each(["debug", "info"] as const)("%s writes a formatted line to stdout", (level) => {
    const log = createLogger(undefined, { now });
    log[level]("hello");
    expect(outSpy).toHaveBeenCalledTimes(1);
    expect(outSpy).toHaveBeenCalledWith(`${FIXED} ${ICON[level]} hello\n`);
    expect(errSpy).not.toHaveBeenCalled();
  });

  it.each(["warn", "error"] as const)("%s writes a formatted line to stderr", (level) => {
    const log = createLogger(undefined, { now });
    log[level]("uh oh");
    expect(errSpy).toHaveBeenCalledTimes(1);
    expect(errSpy).toHaveBeenCalledWith(`${FIXED} ${ICON[level]} uh oh\n`);
    expect(outSpy).not.toHaveBeenCalled();
  });

  it("appends JSON-stringified meta to the console line", () => {
    const log = createLogger(undefined, { now });
    log.info("forwarded", { messageId: "m1", channelId: "111" });
    expect(outSpy).toHaveBeenCalledWith(
      `${FIXED} ▸ forwarded {"messageId":"m1","channelId":"111"}\n`,
    );
  });
});

describe("createLogger audit trail", () => {
  it("appends each line as JSONL that parses to { time, level, msg, ...meta }", () => {
    const auditFile = join(dir, "audit.jsonl");
    const log = createLogger(auditFile, { now });

    log.info("observed", { channelId: "111" });
    log.error("delivery failed", { attempt: 3 });

    const lines = readFileSync(auditFile, "utf8").trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]!)).toEqual({
      time: FIXED,
      level: "info",
      msg: "observed",
      channelId: "111",
    });
    expect(JSON.parse(lines[1]!)).toEqual({
      time: FIXED,
      level: "error",
      msg: "delivery failed",
      attempt: 3,
    });
  });

  it("writes an audit line with no meta as just { time, level, msg }", () => {
    const auditFile = join(dir, "audit.jsonl");
    const log = createLogger(auditFile, { now });
    log.debug("tick");

    const lines = readFileSync(auditFile, "utf8").trim().split("\n");
    expect(JSON.parse(lines[0]!)).toEqual({ time: FIXED, level: "debug", msg: "tick" });
  });

  it("creates the audit file's parent directory if missing", () => {
    const auditFile = join(dir, "nested", "deep", "audit.jsonl");
    const log = createLogger(auditFile, { now });
    log.info("created");
    expect(readFileSync(auditFile, "utf8")).toContain('"msg":"created"');
  });
});
