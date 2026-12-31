import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    globals: true,
    // A.4B.3-Fix4: deterministic offline provider isolation, independent of the inherited shell environment (see the file's header).
    setupFiles: ["./tests/setup/offlineProviderEnv.ts"],
  },
});
