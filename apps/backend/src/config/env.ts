import dotenv from "dotenv";
import { z } from "zod";

// Load .env from disk for real `npm run dev`/`npm start`/production runs -
// but NEVER under Vitest. Automated tests must be fully isolated from
// whatever a developer has configured in their own local
// apps/backend/.env (see tests/env.test.ts, which repeatedly deletes and
// re-sets AI_PROVIDER/ANTHROPIC_API_KEY on process.env across many fresh
// `vi.resetModules()` + re-import cycles within a single file, to exercise
// every combination deterministically). Vitest sets process.env.VITEST
// for every worker process it spawns, so that's the signal used here -
// this has no effect on `npm run dev`/`npm start`/production, where
// VITEST is never set and dotenv.config() runs exactly as it always has.
//
// Without this guard, dotenv.config() unconditionally re-reads the real
// .env file from disk every single time config/env.ts's module is
// re-evaluated (which tests/env.test.ts does deliberately, many times,
// via vi.resetModules()). dotenv.config() only sets a variable when it is
// not already present in process.env - so the moment a test does
// `delete process.env.AI_PROVIDER` to exercise the "unset -> defaults to
// mock" schema behavior and then re-imports env.ts, dotenv.config() sees
// AI_PROVIDER is now undefined and immediately repopulates it from the
// developer's real .env file (e.g. "anthropic", if that's what they have
// configured locally for manual testing) - silently defeating the test's
// own env manipulation and making the whole suite's AI_PROVIDER-dependent
// behavior depend on whatever a given developer's machine happens to have
// in its local .env, rather than on the schema's documented "mock" default
// or whatever a given test explicitly set.
if (!process.env.VITEST) {
  dotenv.config();
}

/**
 * Validate process.env once at startup and export a typed, trusted object.
 * Fail fast with a clear message rather than letting `undefined` leak into
 * business logic (e.g. a missing DATABASE_URL surfacing as a cryptic Prisma
 * error three layers down).
 */
const DEVELOPMENT_SESSION_SECRET = "dev-only-insecure-session-secret-change-me";
const MIN_PRODUCTION_SECRET_LENGTH = 32;

/** Why a session secret is not acceptable in production, or null. The value itself is never part of the answer. */
export function productionSessionSecretProblem(secret: string): string | null {
  if (secret === DEVELOPMENT_SESSION_SECRET) return "SESSION_SECRET is missing or is the published development default";
  if (/change[-_ ]?me|placeholder|example|your[-_ ]?secret/i.test(secret)) return "SESSION_SECRET is a placeholder";
  if (secret.trim().length < MIN_PRODUCTION_SECRET_LENGTH) return `SESSION_SECRET must have at least ${MIN_PRODUCTION_SECRET_LENGTH} characters`;
  if (new Set(secret).size < 10) return "SESSION_SECRET is not random enough";
  return null;
}

const envSchema = z.object({
  // Required, with no default. A deployment that forgets NODE_ENV must not start
  // as a development server (mock sign-in, non-secure cookies, default secret).
  NODE_ENV: z.enum(["development", "test", "production"], {
    required_error: "must be set explicitly to development, test or production",
  }),
  PORT: z.coerce.number().int().positive().default(4000),
  // Defaults match docker-compose.yml so `docker compose up` + no .env just works.
  // Override in .env for anything else (a hosted DB, different credentials).
  DATABASE_URL: z
    .string()
    .min(1)
    .default("postgresql://postgres:postgres@localhost:5432/ai_course_builder"),
  CORS_ORIGIN: z.string().min(1).default("http://localhost:5173"),
  // HMAC key for the stored form of session tokens (see
  // modules/identity/session.service.ts). The default exists for local
  // development and tests only: loadEnv() refuses it, and any other weak or
  // placeholder value, when NODE_ENV is "production".
  SESSION_SECRET: z.string().min(1).default(DEVELOPMENT_SESSION_SECRET),
  // Explicit opt-in for the credential-free mock sign-in (providers/auth). It is
  // needed in addition to NODE_ENV=development, so one wrong value cannot expose
  // it. loadEnv() refuses "true" in production.
  DEV_MOCK_AUTH_ENABLED: z.enum(["true", "false"]).default("false"),
  // Google OAuth/OIDC (Task 2 identity layer). Left optional/empty rather
  // than required so the app can still boot and be exercised via the mock
  // provider before real credentials are configured; google.provider.ts
  // throws a clear 503 if a request actually needs these and they're unset.
  GOOGLE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_SECRET: z.string().optional(),
  GOOGLE_OAUTH_REDIRECT_URI: z.string().optional(),
  // Task 3B. Local-filesystem root for StorageAdapter (see
  // lib/storage/LocalFilesystemStorageAdapter.ts) - relative paths resolve
  // against the backend package's cwd. Not used by any other module;
  // domain/service code never reads this directly, only the adapter does.
  UPLOAD_STORAGE_DIR: z.string().min(1).default("storage/uploads"),
  // Phase 2 AI provider selection (providers/ai/registry.ts). "mock" stays
  // the default so existing tests/local dev never require an Anthropic key
  // or make a real network call - only an operator explicitly setting
  // AI_PROVIDER=anthropic opts into the real provider, and even then only
  // after the startup check below confirms ANTHROPIC_API_KEY is present.
  // Note: the "slides" generation stage is ALWAYS routed to "mock"
  // regardless of this setting - see generation.service.ts's
  // resolveProviderForStage - because Gamma (the designated production
  // slide provider) is not yet implemented; this env var only controls the
  // text-generation stages (brief_analysis/research/strategy/outline/script).
  AI_PROVIDER: z.enum(["mock", "anthropic"]).default("mock"),
  // P3B-2B.10C-A3c. DEVELOPMENT ONLY opt-in for the MOCK Slide Plan creation route. The route additionally requires
  // NODE_ENV !== "production" and re-reads process.env per request (see lessonPlans/slidePlanSourcePolicy.ts), so this
  // entry only validates the value at startup; production can never enable the route.
  SLIDE_PLAN_DEV_FIXTURES: z.enum(["true", "false"]).default("false"),
  // Optional because "mock" (the default) never needs it - see the
  // fail-fast check in loadEnv() below, which requires this ONLY when
  // AI_PROVIDER is explicitly set to "anthropic". Never logged.
  ANTHROPIC_API_KEY: z.string().optional(),
  // claude-sonnet-5-5: current mid-tier Claude model, chosen for the same
  // cost/latency/quality tradeoff reasoning that previously selected
  // gpt-6.1-sol over OpenAI's flagship/nano tiers - near-flagship
  // instructional-writing/reasoning quality for structured course-content
  // generation, well below Opus-tier cost/latency. Freely overridable; no
  // stage handler or provider hardcodes a model name.
  //
  // Only the bare default is set here. Pricing is resolved per request from the
  // model recorded on the job, never from this default - see pricing.ts.
  ANTHROPIC_MODEL: z.string().default("claude-sonnet-5-5"),
  // Credit <-> provider-cost conversion. Kept as two
  // separate, explicit business parameters rather than one opaque
  // multiplier, so the margin and the credit's dollar value are each
  // independently visible/auditable (see providers/ai/pricing.ts, which
  // consumes both). Neither has anything to do with ANTHROPIC_API_KEY or
  // the Anthropic organization's own billing - these govern only what the
  // app charges in its own internal credits.
  //
  // TARGET_GROSS_MARGIN: the fraction of customer-facing revenue that is margin,
  // not provider cost: customerUsd = providerUsdCost / (1 - TARGET_GROSS_MARGIN).
  // The default is an EXAMPLE value, not a recommendation. Must be in [0, 1): at 1
  // the formula divides by zero, so it is bounded here to fail fast.
  TARGET_GROSS_MARGIN: z.coerce
    .number()
    .min(0, "TARGET_GROSS_MARGIN must be >= 0")
    .max(0.99, "TARGET_GROSS_MARGIN must be < 1 (a margin of 1 implies infinite price)")
    .default(0.5),
  // USD_PER_CREDIT: what one app credit is worth in customer-facing USD. EXAMPLE
  // default: 0.01 (100 credits = $1.00). Must be positive.
  USD_PER_CREDIT: z.coerce.number().positive("USD_PER_CREDIT must be a positive number").default(0.01),
  // Stale RUNNING generation jobs: how long a
  // GenerationJob may sit RUNNING (see GenerationJob.claimedAt) before
  // generation.worker.ts's recoverStaleRunningJobs treats it as abandoned
  // by whichever worker claimed it (most likely cause: a backend
  // process crash/restart mid-provider-call) rather than genuinely still
  // in flight. Deliberately generous (10 minutes) relative to today's
  // single-shot text-generation provider calls, which normally complete in
  // well under a minute - this is a safety net for a crashed worker, not a
  // per-stage SLA, and recovering a job that is still genuinely (if
  // unusually slowly) running would incorrectly fail it. Configurable here
  // rather than hardcoded so a future long-running external-provider stage
  // (e.g. Audio, named explicitly in that task) can be given a longer
  // timeout without a code change, the same way every other
  // business-tunable constant in this file is.
  GENERATION_JOB_STALE_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .positive("GENERATION_JOB_STALE_TIMEOUT_MS must be a positive number")
    .default(600_000),
  // TASK 13B (Credit Packages + Stripe Checkout). Optional/lazy-validated,
  // mirroring the GOOGLE_CLIENT_ID/GOOGLE_CLIENT_SECRET pattern above - the
  // app must still boot and every unrelated test must still run with no
  // Stripe credentials configured. stripe.client.ts's getStripeSecretKey()/
  // getStripeWebhookSecret() throw a clear 503 (same HttpError(503, ...)
  // shape as google.provider.ts's getClient()) only when a request actually
  // needs one of these and it's unset. No Stripe Price IDs are configured
  // here: Checkout Sessions are created with inline `price_data` (the
  // server-controlled catalog, packages/shared's CREDIT_CATALOG, already
  // supplies the amount/currency/name Stripe needs), so there is no
  // per-package price-id-or-equivalent config to add beyond these two keys.
  STRIPE_SECRET_KEY: z.string().optional(),
  STRIPE_WEBHOOK_SECRET: z.string().optional(),
  // TASK 14 (Voice Generation) / Task 14A.1 Decision 2: TTS provider
  // selection, mirroring AI_PROVIDER's exact pattern one abstraction over
  // (providers/tts/registry.ts, not providers/ai/registry.ts) - "mock"
  // stays the default so existing tests/local dev never require an
  // ElevenLabs key or make a real network call; only an operator explicitly
  // setting TTS_PROVIDER=elevenlabs opts into the real provider, and even
  // then only after the startup check below confirms ELEVENLABS_API_KEY is
  // present. Deliberately a SEPARATE variable from AI_PROVIDER - voice
  // generation is not a text-completion stage and does not go through
  // providers/ai/registry.ts at all (see generation.service.ts's
  // resolveProviderForStage, which branches on `stage === "voice"` before
  // ever consulting AI_PROVIDER).
  TTS_PROVIDER: z.enum(["mock", "elevenlabs"]).default("mock"),
  // Optional because "mock" (the default) never needs it - same fail-fast
  // check below as ANTHROPIC_API_KEY/AI_PROVIDER. Never logged.
  ELEVENLABS_API_KEY: z.string().optional(),
  // eleven_flash_v2_5: the current ElevenLabs model id for the
  // Flash/Turbo tier
  // (lowest per-character cost, 40,000-character per-request limit, the
  // model name for "Flash v2.5"
  // cost-planning reference - see providers/tts/pricing.ts's own doc
  // comment for the full citation). Freely overridable; no provider code
  // hardcodes a model id - this is the single source of truth, exactly
  // like ANTHROPIC_MODEL is for the text provider.
  ELEVENLABS_MODEL_ID: z.string().default("eleven_flash_v2_5"),
  // TASK 15B.5B (Real Video Pipeline Integration): video renderer
  // selection, mirroring TTS_PROVIDER's exact pattern one abstraction
  // over (providers/video/registry.ts) - "mock" stays the default so
  // existing tests/local dev never require ffmpeg/ffprobe/soffice/
  // pdftoppm to be installed; only an operator explicitly setting
  // VIDEO_RENDERER=ffmpeg opts into the real renderer. Unlike
  // TTS_PROVIDER/AI_PROVIDER there is no API key to validate here -
  // "ffmpeg" depends on local binaries, not a remote credential - so
  // there is no matching cross-field check in loadEnv() below. Binary
  // availability is instead checked lazily, only when a "video" job
  // actually runs with this set to "ffmpeg" (see
  // lib/video/binaryCheck.ts's checkAllVideoTools and
  // video.service.ts's runVideoGeneration), never at startup - this
  // intentionally mirrors binaryCheck.ts's own existing "do NOT run at
  // ordinary backend startup" posture rather than introducing a new
  // startup health check.
  VIDEO_RENDERER: z.enum(["mock", "ffmpeg"]).default("mock"),
});

export type Env = z.infer<typeof envSchema>;

function loadEnv(): Env {
  const parsed = envSchema.safeParse(process.env);
  if (!parsed.success) {
    console.error("Invalid environment configuration:");
    for (const issue of parsed.error.issues) {
      console.error(`  - ${issue.path.join(".")}: ${issue.message}`);
    }
    throw new Error("Environment validation failed. Check your .env file against .env.example.");
  }
  // Zod's schema-level validation can't easily express "ANTHROPIC_API_KEY
  // is required only when AI_PROVIDER=anthropic" (a cross-field
  // condition), so it's checked explicitly here, at the same fail-fast
  // module-load point as every other env problem. Never fires when
  // AI_PROVIDER is "mock" (the default), even if ANTHROPIC_API_KEY is
  // unset - see providers/ai/claudeProvider.ts and registry.ts for how the
  // two combine at runtime.
  if (parsed.data.AI_PROVIDER === "anthropic" && !parsed.data.ANTHROPIC_API_KEY) {
    throw new Error("ANTHROPIC_API_KEY is required when AI_PROVIDER=anthropic");
  }
  // TASK 14 (Voice Generation): same cross-field check, one abstraction
  // over - see TTS_PROVIDER's own doc comment above.
  if (parsed.data.TTS_PROVIDER === "elevenlabs" && !parsed.data.ELEVENLABS_API_KEY) {
    throw new Error("ELEVENLABS_API_KEY is required when TTS_PROVIDER=elevenlabs");
  }
  if (parsed.data.NODE_ENV === "production") {
    const problem = productionSessionSecretProblem(parsed.data.SESSION_SECRET);
    if (problem !== null) {
      throw new Error(`${problem}. Generate one with: openssl rand -hex 32`);
    }
    if (parsed.data.DEV_MOCK_AUTH_ENABLED === "true") {
      throw new Error("DEV_MOCK_AUTH_ENABLED must not be enabled in production");
    }
  }
  return parsed.data;
}

export const env = loadEnv();
