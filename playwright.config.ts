import { defineConfig } from "@playwright/test";

/**
 * One smoke test covers the public landing page. Workflow specs (intake,
 * outline approval, ...) are not written yet.
 */
export default defineConfig({
  testDir: "./e2e",
  fullyParallel: true,
  reporter: "list",
  use: {
    baseURL: "http://localhost:5173",
    trace: "on-first-retry",
  },
  webServer: {
    command: "npm run dev --workspace=apps/frontend",
    url: "http://localhost:5173",
    reuseExistingServer: true,
    timeout: 30_000,
  },
});
