/**
 * A.4B.3-Fix4 (F31 / F32): deterministic OFFLINE provider isolation for every Vitest file (registered through `setupFiles` in vitest.config.ts).
 *
 * Why: config/env.ts deliberately does NOT call dotenv under Vitest (`process.env.VITEST`), so the provider configuration a test file sees is whatever the
 * INHERITED process environment contains. A developer shell that exports AI_PROVIDER=anthropic and a real ANTHROPIC_API_KEY (for manual runs) would make
 * resolveProviderForStage / slidePlanGeneration select the real provider (provider "anthropic", model ANTHROPIC_MODEL = "claude-sonnet-5-5") and the worker
 * would try to reach it. Unsetting only the key in a shell is not enough evidence of isolation, so this file makes it explicit and independent of the shell.
 *
 * What it does (test processes only; it is never imported by production code, does not read or write any .env file and never prints a value):
 *  1. Forces the mock providers: AI_PROVIDER=mock, TTS_PROVIDER=mock.
 *  2. Removes every real-provider credential from the test process: ANTHROPIC_API_KEY, ELEVENLABS_API_KEY.
 *  3. Blocks outbound `fetch` to any non-loopback host (best-effort defense in depth: it covers code paths that use the global fetch, which includes the Anthropic
 *     SDK; it is not a network sandbox). A test that needs a fake transport installs its own stub (vi.stubGlobal / injected client), which replaces this wrapper.
 *
 * Tests that deliberately exercise real-provider CONFIGURATION must set their own values explicitly and locally (synthetic keys such as "sk-ant-fake-test-key-never-sent",
 * as tests/claudeProvider.test.ts and tests/env.test.ts already do) and restore them; nothing here prevents that, because this file runs once before each test file.
 * Production defaults (config/env.ts) are untouched. Postgres test URLs, DATABASE_URL and every non-provider variable are left exactly as inherited.
 */
process.env.AI_PROVIDER = "mock";
process.env.TTS_PROVIDER = "mock";
delete process.env.ANTHROPIC_API_KEY;
delete process.env.ELEVENLABS_API_KEY;

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
const realFetch = globalThis.fetch;
if (typeof realFetch === "function") {
  const guardedFetch: typeof fetch = async (input, init) => {
    let host = "";
    try {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;
      host = new URL(url).hostname.toLowerCase();
    } catch {
      host = "";
    }
    if (!LOOPBACK.has(host)) {
      throw new Error("Outbound network access is disabled in tests (offline provider isolation); install a test stub instead.");
    }
    return realFetch(input, init);
  };
  (guardedFetch as unknown as { __offlineGuard: true }).__offlineGuard = true;
  globalThis.fetch = guardedFetch;
}
