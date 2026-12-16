import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@harness/core": fileURLToPath(new URL("./packages/core/src/index.ts", import.meta.url)),
      "@harness/cli/args": fileURLToPath(new URL("./packages/cli/src/args.ts", import.meta.url)),
      "@harness/cli/safety": fileURLToPath(new URL("./packages/cli/src/safety.ts", import.meta.url)),
      "@harness/cli/instructions": fileURLToPath(new URL("./packages/cli/src/instructions.ts", import.meta.url)),
      "@harness/cli/crew": fileURLToPath(new URL("./packages/cli/src/crew.ts", import.meta.url)),
      "@harness/cli/gate": fileURLToPath(new URL("./packages/cli/src/gate.ts", import.meta.url)),
      "@harness/cli/automations": fileURLToPath(new URL("./packages/cli/src/automations.ts", import.meta.url)),
      "@harness/cli/models": fileURLToPath(new URL("./packages/cli/src/models.ts", import.meta.url)),
      "@harness/cli/render": fileURLToPath(new URL("./packages/cli/src/render.ts", import.meta.url)),
      "@harness/cli/thread": fileURLToPath(new URL("./packages/cli/src/thread.ts", import.meta.url)),
      "@harness/cli/memory": fileURLToPath(new URL("./packages/cli/src/memory.ts", import.meta.url)),
      "@harness/cli/runtime": fileURLToPath(new URL("./packages/cli/src/runtime.ts", import.meta.url)),
      "@harness/cli/web/server": fileURLToPath(new URL("./packages/cli/src/web/server.ts", import.meta.url)),
      "@harness/cli/web/board": fileURLToPath(new URL("./packages/cli/src/web/board.ts", import.meta.url)),
      "@harness/cli/web/actions": fileURLToPath(new URL("./packages/cli/src/web/actions.ts", import.meta.url)),
      "@harness/cli/web": fileURLToPath(new URL("./packages/cli/src/web.ts", import.meta.url)),
      "@harness/cli/exit": fileURLToPath(new URL("./packages/cli/src/exit.ts", import.meta.url)),
      "@harness/cli/doctor": fileURLToPath(new URL("./packages/cli/src/doctor.ts", import.meta.url)),
      "@harness/cli/skills": fileURLToPath(new URL("./packages/cli/src/skills.ts", import.meta.url)),
      "@harness/cli/plugins": fileURLToPath(new URL("./packages/cli/src/plugins.ts", import.meta.url)),
      "@harness/cli/init": fileURLToPath(new URL("./packages/cli/src/init.ts", import.meta.url)),
      "@harness/cli/desktop": fileURLToPath(new URL("./packages/cli/src/desktop.ts", import.meta.url)),
    },
  },
  test: {
    include: ["tests/**/*.test.ts"],
    testTimeout: 20_000,
    hookTimeout: 20_000,
    pool: "forks",
  },
});
