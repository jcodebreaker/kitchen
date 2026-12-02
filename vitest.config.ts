import { defineConfig } from "vitest/config";

// Only Kitchen's own unit tests and the bench's pure math: never fixtures, spikes, or agent worktrees under .claude/.
// Many tests spawn real git, node and kitchen processes; 30 s keeps them from timing out on a busy machine.
// vitest.setup.ts: a temp KITCHEN_HOME for every file that doesn't set its own.
export default defineConfig({
  test: { include: ["src/**/*.test.ts", "bench/**/*.test.ts"], testTimeout: 30_000, setupFiles: ["vitest.setup.ts"] },
});
