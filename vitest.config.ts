import { defineConfig } from "vitest/config";

// Scope the collector's test run to its own suite. This keeps vitest from
// wandering into `examples/` (the standalone receiver reference has its own
// dependency-free `*.node-test.mjs` suite run via `node --test`, not vitest).
export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
  },
});
