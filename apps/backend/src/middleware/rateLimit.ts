import rateLimit from "express-rate-limit";

/**
 * In-memory, per-IP rate limiting for login/register. Deliberately simple
 * for Task 2 (no Redis store) - acceptable for a single-process MVP
 * deployment; revisit with a shared store before running multiple backend
 * instances behind a load balancer.
 *
 * A factory rather than a module-level singleton: each call returns a
 * fresh limiter with its own in-memory hit counter. createApp() calls this
 * once per app instance (see identity.routes.ts), so in production - where
 * createApp() runs exactly once at process startup - behavior is identical
 * to a singleton: one limiter, same window/limit, for the life of the
 * process. The difference only matters in tests, which call createApp()
 * once per test case; without this, every test in a file shared one
 * limiter's counter (a module-level singleton persists for the whole test
 * file, since Node/Vitest caches the module), so enough mock-provider
 * sign-ins across a test file's tests could trip the real 10-per-15-minute
 * limit and fail a later, otherwise-unrelated test - not a bug in that
 * test, but cross-test state leakage through a shared limiter. Per-app
 * instantiation isolates tests the same way resetFakeDb() already isolates
 * the fake database, without changing the limiter's window, limit, or
 * enforcement in any way.
 */
export function createAuthRateLimiter() {
  return rateLimit({
    windowMs: 15 * 60 * 1000, // 15 minutes
    limit: 10,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: { message: "Too many attempts. Please try again later." } },
  });
}
