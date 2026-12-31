import { createApp } from "./app";
import { env } from "./config/env";
import { startGenerationWorker } from "./modules/generation/generation.worker";
import { composeSlidePlanSpendMaintenance } from "./modules/generation/slidePlanSpendMaintenance";

const app = createApp();

app.listen(env.PORT, () => {
  console.log(`[backend] listening on http://localhost:${env.PORT} (${env.NODE_ENV})`);
});

// Task 3A's generation worker runs as an in-process poller, started here
// (not inside createApp()) so importing the app for tests never starts a
// background timer - see generation.worker.ts.
// Provider-spend expiry maintenance is independent of production generation readiness (R3-4C.5B, Decision I).
composeSlidePlanSpendMaintenance();
startGenerationWorker();
