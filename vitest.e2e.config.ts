import { defineConfig } from "vitest/config";

// End-to-end scenarios: the built dist/cli.mjs on a pseudo-terminal against the
// stand-in CodeCommit (docs/dev/e2e.md). `bun run build` first.
export default defineConfig({
  test: {
    include: ["e2e/**/*.e2e.test.ts"],
    testTimeout: 60_000,
    hookTimeout: 30_000,
    // Each scenario starts its own lazycc processes; a few at once keep the run short
    // without starving the terminals (a slow render is what some scenarios look for).
    maxWorkers: 4,
  },
});
