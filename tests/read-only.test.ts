import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, expect } from "vitest";

/**
 * T1.3 — Read-only enforcement, as a repeatable guard over the whole collector.
 *
 * The account-safety premise is that the collector NEVER acts on Discord. This
 * test scans every src/ file for the outbound patterns that would break that and
 * fails if any appear in real code. It complements tap.test.ts (which proves the
 * tap behaviourally) by covering files that don't exist yet (forward.ts, index.ts,
 * …) the moment they're added — an early, always-on version of the T5.4 audit.
 *
 * Comments are stripped first so our own safety notes (which necessarily mention
 * `ws.send`, REST, etc.) don't trip the guard; string literals are kept so a real
 * `fetch("https://discord.com/api/…")` would be caught.
 */
const SRC_DIR = fileURLToPath(new URL("../src", import.meta.url));

const FORBIDDEN: { pattern: RegExp; why: string }[] = [
  { pattern: /\bnew\s+WebSocket\b/, why: "opening our own connection to Discord (self-bot pattern)" },
  { pattern: /\.send\s*\(/, why: "transmitting a frame — the collector must only observe" },
  { pattern: /discord(app)?\.com\/api/i, why: "calling Discord REST with the account session" },
];

/**
 * Remove `//` line and block comments while preserving string literals. String-aware
 * so that `//` inside a URL like "https://…" is not mistaken for a comment, and so
 * real string contents remain scannable. (Does not descend into `${}` inside template
 * literals — none in this codebase; the behavioural tap test is the backstop for sends.)
 */
function stripComments(src: string): string {
  let out = "";
  let quote: string | null = null;
  for (let i = 0; i < src.length; i += 1) {
    const c = src[i];
    const c2 = src[i + 1];
    if (quote) {
      out += c;
      if (c === "\\") {
        out += src[i + 1] ?? "";
        i += 1;
      } else if (c === quote) {
        quote = null;
      }
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      quote = c;
      out += c;
      continue;
    }
    if (c === "/" && c2 === "/") {
      while (i < src.length && src[i] !== "\n") i += 1;
      out += "\n";
      continue;
    }
    if (c === "/" && c2 === "*") {
      i += 2;
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) i += 1;
      i += 1; // land on the closing '/', loop's i += 1 steps past it
      continue;
    }
    out += c;
  }
  return out;
}

function tsFiles(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...tsFiles(full));
    else if (entry.name.endsWith(".ts")) found.push(full);
  }
  return found;
}

describe("collector is read-only (no outbound to Discord)", () => {
  const files = tsFiles(SRC_DIR);

  it("finds source files to scan", () => {
    expect(files.length).toBeGreaterThan(0);
  });

  it.each(files)("%s contains no send / connect / REST call", (file) => {
    const code = stripComments(readFileSync(file, "utf8"));
    const hits = FORBIDDEN.filter(({ pattern }) => pattern.test(code)).map(({ why }) => why);
    expect(hits, `forbidden outbound in ${file}: ${hits.join("; ")}`).toEqual([]);
  });
});

describe("stripComments", () => {
  it("drops comments but keeps string contents (incl. // inside URLs)", () => {
    const src = [
      'const a = "https://discord.com/api"; // ws.send( in a comment',
      "/* new WebSocket in a block comment */",
      "const b = 1;",
    ].join("\n");
    const out = stripComments(src);
    expect(out).toContain('"https://discord.com/api"'); // string preserved
    expect(out).not.toContain("ws.send("); // line comment gone
    expect(out).not.toContain("new WebSocket"); // block comment gone
    expect(out).toContain("const b = 1;");
  });
});
