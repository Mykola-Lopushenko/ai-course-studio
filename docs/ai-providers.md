# AI provider integration (Task 9)

This document covers the real Claude (Anthropic)-backed AI provider added
alongside the existing mock provider: how provider selection works, how
stage output is validated, what is and isn't actually sent to the model,
and how to verify the whole thing end-to-end locally with a real API key.

**Slides are explicitly excluded from this provider.** Gamma is the
intended production slide-generation provider and is not implemented yet. Until that's resolved, the "slides" generation stage always
uses the deterministic mock provider, regardless of what `AI_PROVIDER` is
set to - see "How provider selection works" below.

## Supported providers

Two providers implement the `AiProvider` interface
(`apps/backend/src/providers/ai/types.ts`) and are registered by name in
`apps/backend/src/providers/ai/registry.ts`:

- **`mock`** (`mockProvider.ts`) - deterministic, offline, no network call,
  no API key. This is the default and is what every existing test and local
  dev session uses unless explicitly opted out. Safe to run any number of
  times at zero cost. Also the ONLY provider the "slides" stage ever
  actually reaches, regardless of `AI_PROVIDER` (see below).
- **`anthropic`** (`claudeProvider.ts`) - calls the real Anthropic Claude
  API (Messages API, with structured JSON output via `output_config`) and
  returns real, model-generated content for the five text-generation
  stages (brief_analysis/research/strategy/outline/script). Costs real
  money per call and requires a real API key.

Both are registered unconditionally (see `registry.ts`'s doc comment) -
`anthropic` is always present in the registry, but is only ever actually
reachable when `AI_PROVIDER=anthropic` is configured AND the stage is not
`slides`, per the selection mechanism below.

## How provider selection works

- `AI_PROVIDER` env var, read in `apps/backend/src/config/env.ts`, one of
  `"mock"` (default) or `"anthropic"`.
- `generation.service.ts`'s `resolveProviderForStage(stage)` is the single
  place that decides what gets written onto a new `GenerationJob`'s
  `provider`/`model` columns at job-creation time:
  - For `brief_analysis`, `research`, `strategy`, `outline`, `script`:
    `provider = env.AI_PROVIDER`, `model = env.ANTHROPIC_MODEL` (if
    `AI_PROVIDER === "anthropic"`) or `"mock"` otherwise.
  - For `slides`: **always** `provider = "mock"`, `model = "mock"`,
    regardless of `env.AI_PROVIDER`. This is a deliberate, hardcoded
    override, not an env-var-driven choice - see the function's own doc
    comment in `generation.service.ts` for the full rationale (Gamma not
    yet implemented).
- `getAiProvider(name)` in `registry.ts` resolves `job.provider` (set at
  job-creation time as above) to the matching `AiProvider` instance - the
  worker (`generation.worker.ts`'s `runClaimedJob`) never re-derives this
  from `env.AI_PROVIDER` itself; it just reads whatever was already
  persisted on the job row.
- **Fail-fast startup check**: if `AI_PROVIDER=anthropic` is set but
  `ANTHROPIC_API_KEY` is empty, `env.ts`'s `loadEnv()` throws at
  module-load time and the backend refuses to start at all - this is
  caught long before any generation job runs. With `AI_PROVIDER=mock` (the
  default), `ANTHROPIC_API_KEY` is never required and can be left empty.
- `ClaudeProvider.generate()` also re-checks `env.ANTHROPIC_API_KEY` itself
  and throws `GenerationValidationError` if it's missing - defensive
  belt-and-suspenders in case the provider is ever invoked by means other
  than the registry, but in normal operation the startup check above means
  this branch should never actually fire.

## Required Anthropic environment variables

Set in `apps/backend/.env` (copy from `apps/backend/.env.example`):

| Variable | Required | Default | Notes |
|---|---|---|---|
| `AI_PROVIDER` | No | `"mock"` | Set to `"anthropic"` to use the real provider for the five text stages. Never affects `slides`. |
| `ANTHROPIC_API_KEY` | Only when `AI_PROVIDER=anthropic` | *(empty)* | Never logged, never returned to the frontend. Backend fails to start if required and missing. |
| `ANTHROPIC_MODEL` | No | `"claude-sonnet-5-5"` | Freely overridable; see "Model configuration" below. Must have a matching entry in `providers/ai/pricing.ts`'s `PRICING_TABLE`, or jobs fail loudly at quote/charge time rather than billing $0. |
| `TARGET_GROSS_MARGIN` | No | `0.50` | Example target gross margin used to convert provider USD cost into customer-facing USD; see "Real dollar-cost/credit calculation" below. Must be in [0, 1). |
| `USD_PER_CREDIT` | No | `0.01` | What one app credit is worth in customer-facing USD (100 credits = $1.00). Must be positive. |

## Model configuration

The default model is **`claude-sonnet-5-5`**, chosen for near-flagship
instructional-writing/reasoning quality at a fraction of Opus-tier
cost/latency - the same cost/latency/quality tradeoff reasoning that
previously picked `gpt-6.1-sol` over OpenAI's flagship/nano tiers.

Override it by setting `ANTHROPIC_MODEL` in `.env` to any other model name
your account has access to. This is a **single global model for every
text-generation stage** in this MVP (brief, research, strategy, outline,
and script all use the same `env.ANTHROPIC_MODEL`) - no stage handler or
prompt builder hardcodes a model name, so changing `ANTHROPIC_MODEL`
changes every one of those stages' models in one place. The `slides` stage
never uses this setting at all (always `"mock"` - see above). Per-stage
model selection among the five text stages is not implemented and would be
a future enhancement if a particular stage turns out to need a different
quality/cost tradeoff.

## How structured output is validated

Every provider response is validated against a stage-specific Zod schema
before it's ever persisted:

- Schemas live in `packages/shared/src/schemas/` - `canonicalBrief.ts`
  (brief), `research.ts`, `strategy.ts`, `outline.ts`, plus `script.ts` and
  `slide.ts` (reused as-is; `slide.ts`'s schema is only ever actually
  exercised against the mock provider's output in production, per the
  routing guard above).
- `claudeProvider.ts`'s `STAGE_OUTPUT_SCHEMAS` maps each `GenerationJob`
  stage name to its schema.
- Structured output is requested from the Claude Messages API via
  `output_config.format` with `type: "json_schema"` and a JSON Schema
  object converted from the stage's Zod schema (`zod-to-json-schema`), the
  current, non-beta mechanism for constraining a Messages API response's
  shape. The resulting JSON text is parsed and then **re-validated against
  the actual Zod schema** server-side (belt-and-suspenders, in case the
  JSON Schema conversion is ever looser than the Zod schema's own
  refinements).
- **On validation failure** (schema mismatch, unparsable/non-JSON response
  text, or an empty response), `claudeProvider.ts` throws
  `GenerationValidationError`. The existing job state machine
  (`generation.worker.ts`) already maps this error type to
  `GenerationJobStatus.FAILED_VALIDATION` - no new error-handling plumbing
  was added for this; it reuses the path that already existed for the mock
  provider's own validation failures.

## Mock vs. Anthropic - when to use which

- **Local dev / running tests**: use `mock` (the default - just don't set
  `AI_PROVIDER` at all, or set it to `"mock"` explicitly). Every existing
  automated test, and the day-to-day frontend dev loop, is written against
  the mock provider and needs no API key or network access.
- **Real generation**: set `AI_PROVIDER=anthropic` and a real
  `ANTHROPIC_API_KEY` only when you actually want real, model-generated
  content for the five text stages and are willing to incur the associated
  Anthropic usage cost. `slides` always stays on `mock` either way. See
  "Manual verification" below for exact steps and a cost caveat.

## Known limitation: source material content is not sent to any provider

**Neither the mock provider nor the real Anthropic provider ever receives
the actual content of an uploaded or linked `SourceMaterial`.** Only
metadata (id, kind, title) flows into a generation job's `stageInput` -
never extracted file text, never fetched link content, never a note's full
body beyond what's already captured as metadata.

Concretely: `apps/backend/src/modules/sources/sources.service.ts` contains a
function, `resolveSourceMaterialsForAi`, that *would* assemble real
per-source content (note text, a link's URL, or a placeholder string for an
uploaded file) - but it is dead code. Nothing calls it. No stage handler or
prompt builder wires it in.

This is a genuine, pre-existing architectural gap, confirmed by reading the
code - **not** something this task was scoped to fix or claims to fix.
Explicitly out of scope: no RAG pipeline, no file-text-extraction pipeline,
and no live web search were added. The research-stage prompt
(`prompts/research.ts`) is written to be honest about this: it tells the
model it has no live web access and must not fabricate citations or URLs,
drawing only on what's actually in context (brief content + an optional
scope note) plus its own general knowledge, marking unsupported claims as
low/medium-confidence "inferences" rather than cited "facts".

**For a future developer**: do not assume uploaded source files or linked
URLs currently influence any AI-generated output - they don't. Treat real
source-content extraction, retrieval, and/or live web research as a
**future capability** to design and build, not something already wired up
that merely needs a tweak. `resolveSourceMaterialsForAi` is a reasonable
starting point for that future work, but as it stands today it is unused
and its "uploaded file" branch doesn't even extract real file text - it
returns a placeholder string.

## Usage metadata

When the Anthropic provider runs, it captures the response's token-usage
fields (`input_tokens`, `output_tokens`, and `cache_creation_input_tokens`/
`cache_read_input_tokens` when present - note these are Claude's own field
names, NOT OpenAI's `prompt_tokens`/`completion_tokens`/`total_tokens`) and
the actual model string the API reports, and returns them as
`usageMetadata` on `GenerationResult`. The generation worker persists this
onto:

- `GenerationJob.usageMetadataJson` (nullable JSON column) - the raw
  `{model, inputTokens, outputTokens, cacheCreationInputTokens,
  cacheReadInputTokens}` object.
- `GenerationJob.model` - the model name, set directly as its own column.

The mock provider never populates usage metadata (nothing to report - no
real API call happened), so this column stays `null` for mock-generated
jobs (including every `slides` job, since those always run on `mock`).

**Real dollar-cost/credit calculation.** The token
counts captured above feed a real, auditable pricing pipeline for every
real-provider job - see `providers/ai/pricing.ts` for the full
implementation and `apps/backend/.env.example` for the two business
parameters it reads. The pipeline is three independent, explicit steps,
never one hidden multiplier:

1. **Provider raw USD cost** - real usage x that provider/model's own
   published per-token USD rates (`pricing.ts`'s `PRICING_TABLE`, keyed by
   `"<provider>:<model>"` - currently one entry, `anthropic:claude-sonnet-5-5`,
   sourced from Anthropic's Claude Platform docs, with a `source` URL and
   `lastVerified` date on the entry itself for future refresh/audit). A
   (provider, model) pair with no entry fails loudly
   (`UnknownModelPricingError`) rather than silently charging $0.
2. **Customer-facing USD value** - `customerUsd = providerUsdCost / (1 -
   TARGET_GROSS_MARGIN)` (an example default, configured in `.env`, never
   hardcoded as an unexplained constant).
3. **App credits** - `credits = ceil(customerUsd / USD_PER_CREDIT)` (default
   $0.01/credit, also configured in `.env`; always rounds UP, never
   fractional).

This same pipeline is used for TWO different things, at two different
times, both in `pricing.ts`/`generation.service.ts`:

- **Quote-time reservation ceiling** (`generation.service.ts`'s
  `estimateCreditsForStage`): before any real generation happens, this
  computes a conservative WORST-CASE estimate - an approximate input-token
  count from the actual resolved prompt (reusing `buildStagePrompt`, the
  same prompt-building code the real job will use) plus the real,
  already-enforced `DEFAULT_MAX_TOKENS` output cap - and prices that
  through the same three steps above. This ceiling is what gets reserved
  (never calculated on the frontend), and is recorded into the quote's
  `costDriversJson` for audit. Mock-provider stages (and `slides`, always)
  keep the original flat 100-credit placeholder - there's no real provider
  cost to derive a ceiling from.
- **Post-generation actual charge** (`claudeProvider.ts`): once a real job
  finishes, this prices the REAL token usage the API actually reported
  (`input_tokens`/`output_tokens`/cache fields), replacing the old flat
  "80% of the estimate" placeholder entirely. The mock provider
  deliberately keeps that old 80%-of-estimate behavior - it's an
  intentional deterministic test fixture, not a real cost model.

Because the quote-time ceiling is conservative, the actual charge is
expected to stay at or below it; `billing.service.ts`'s `reconcileJobSuccess`
still contains a defensive, explicitly-logged interim safeguard (caps the
charge at the reservation and warns loudly if an estimate ever misses -
never silently charges beyond what was reserved) pending a full
`PAUSED_FOR_CREDITS`/top-up flow, not yet built.

**Three distinct numbers, never confused with each other:** the provider's
raw USD cost (what Anthropic actually bills), the customer-facing USD value
(provider cost plus this app's margin), and app credits (that USD value, in
$0.01 units - the only one the user ever sees). App credits are an
internal/customer-facing billing unit ONLY; they are never tied to, and
never expose, the user's or organization's actual Anthropic account
balance.

## Troubleshooting

| Symptom | Cause | What happens | Where to look |
|---|---|---|---|
| Backend won't start; error mentions `ANTHROPIC_API_KEY is required when AI_PROVIDER=anthropic` | `AI_PROVIDER=anthropic` is set but `ANTHROPIC_API_KEY` is empty | Backend process exits before listening on any port | Backend startup console output |
| A text-generation-stage job ends in `FAILED_VALIDATION` with a message like "Claude provider rejected the request (invalid API key, model, or request shape)" | Anthropic returned HTTP 400/401/403/404 - typically an invalid/revoked API key, a bad/inaccessible model name in `ANTHROPIC_MODEL`, or a malformed request | Job status `FAILED_VALIDATION`; `errorMessage` column holds the sanitized message above | `GenerationJob.errorMessage` via the API/UI, and the full original SDK error in the server console (`[claude-provider] request failed: ...`) |
| A text-generation-stage job ends in plain `FAILED` with "Claude provider request failed (transient error - see server logs)" | Anthropic returned 429 (rate limit), a 5xx, 529 ("overloaded"), or a network/timeout error with no status code | Job status `FAILED`; this is transient - start a new generation (new quote + job) to retry | Same as above - full error detail is server-console-only |
| A text-generation-stage job ends in `FAILED_VALIDATION` with a message like "Claude provider output failed schema validation for stage ..." | The model's structured-output response didn't actually satisfy the stage's Zod schema on re-validation (rare, given the requested JSON Schema already constrains the response) | Job status `FAILED_VALIDATION` | `errorMessage` has the stage name; the full Zod validation error is logged server-side only, not persisted in full on the job row |
| A `slides` job runs on `mock` even though `AI_PROVIDER=anthropic` | Expected, not a bug - see "How provider selection works" above (Gamma, the designated slide provider, is not yet implemented) | Deterministic mock output, as always for slides | `generation.service.ts`'s `resolveProviderForStage` |

**The API key itself is never logged anywhere, in any of the above cases** -
`mapClaudeError` in `claudeProvider.ts` logs the raw SDK error object (which
could theoretically echo back request details depending on the SDK) only to
the server console, and only ever returns a hand-written, sanitized message
string on the error surfaced to the job/frontend. Still, treat server
console logs as sensitive in the same way you'd treat any backend log that
might include request internals, and never paste raw server logs into a
public bug report without checking them first.

---

## Manual verification (Phase 6) - running a real generation locally

The steps below walk through configuring a real Anthropic key and
exercising the full pipeline once, end-to-end, through a small test course.
Run them on your own machine.

### 1. Configure `.env`

1. If you don't already have one, copy `apps/backend/.env.example` to
   `apps/backend/.env`.
2. Set:
   ```
   AI_PROVIDER="anthropic"
   ANTHROPIC_API_KEY="sk-ant-...your real key..."
   ```
   Leave `ANTHROPIC_MODEL` on its default (`claude-sonnet-5-5`) unless you
   have a specific reason to override it - and if you do override it, add a
   matching entry to `providers/ai/pricing.ts`'s `PRICING_TABLE` first, or
   that model's jobs will fail loudly at quote/charge time instead of
   billing $0.
3. **Type your real key directly into your local `apps/backend/.env`
   file only.** Never paste it into a shared terminal, a chat window, a
   commit, or anywhere else that might be logged or synced. `.env` is
   already gitignored at the repo root - confirmed in `.gitignore`:
   ```
   # env / secrets
   .env
   .env.*
   !.env.example
   ```
   so `apps/backend/.env` will not be picked up by `git add`/`git status`
   as a trackable file. Still, double-check `git status` shows nothing
   under `apps/backend/.env` before any commit, as a second line of
   defense.

### 2. Run the setup commands

1. From the **repo root**:
   ```
   npm install
   ```
   (pulls in `@anthropic-ai/sdk` and `zod-to-json-schema`, which
   `claudeProvider.ts` depends on).
2. Regenerate the Prisma client (not strictly required for this change -
   no new columns were added; the existing `provider`/`model`/
   `usageMetadataJson` columns on `GenerationJob` are fully generic and
   already cover Anthropic's shapes - but harmless to re-run):
   ```
   npm run prisma:generate --workspace=apps/backend
   ```
3. Restart the backend:
   ```
   npm run dev:backend
   ```
   (or `npm run dev` for both backend and frontend together). Confirm it
   starts without the `ANTHROPIC_API_KEY is required` error - if it throws
   that, double check step 1.

### 3. Where each action lives in the UI

- **Setup -> Brief -> Research -> Strategy -> Outline**: all on the course
  workspace page, `/app/courses/:id` (`CourseDetailPage.tsx`). These five
  stages are tabs on that same page (`StageProgress`/tab labels: "Setup",
  "Brief", "Research", "Strategy", "Outline").
- **Script -> Slides -> PowerPoint**: on the lesson workspace page,
  `/app/courses/:courseId/lessons/:lessonId` (`LessonWorkspacePage.tsx`),
  reached via a lesson link from the approved Outline tab. This page hosts
  the script panel (which will use Claude, once `AI_PROVIDER=anthropic`)
  and the slide-deck panel (which always uses the mock provider, including
  the "Render PowerPoint" / "Re-render PowerPoint" button and a
  "Download .pptx" link once rendered - none of that pipeline involves
  Claude).

### 4. The verification sequence

Using a **small test course** (short title/topic, minimal intake answers,
one module with one or two lessons) to keep real API cost low:

1. Create or open a test course and complete intake (Setup tab).
2. Generate the **Canonical Brief** (Brief tab) and confirm/approve it.
3. Generate **Strategy** (Strategy tab) and approve/waive it.
4. Generate the **Outline** (Outline tab).
5. **Approve** the Outline.
6. Open a lesson from the approved outline (lesson workspace page) and
   generate its **Lesson Script**.
7. **Approve** the Script.
8. Generate **Slides** for that lesson - this runs on the mock provider
   even with `AI_PROVIDER=anthropic` set; confirm the resulting
   `GenerationJob.provider` is `"mock"` if you want to double-check the
   routing guard directly.
9. Click **Render PowerPoint** on the slide-deck panel.
10. Click **Download .pptx** and open the file to confirm it's a real,
    editable PowerPoint deck.

**Research** can reasonably be tested as a separate, isolated step (just
run it once on the Research tab and read the output) rather than as part of
the above 10-step sequence - it isn't a hard dependency of Strategy/Outline
in the UI flow, and testing it alone makes it easier to specifically check
that it behaves per the "no live web access, no fabricated citations"
limitation described above.

### 5. Cost caveat

This is a rough estimate, not a bill - Anthropic's actual per-token pricing
for whatever model you end up running, and the real size of the prompts
this codebase builds for each stage, are the only accurate source of truth.
The modest context each stage prompt actually sends (a confirmed brief, a
short outline, one lesson's script - not whole-course dumps) for the four
remaining Claude-backed stages (brief/research/strategy/outline/script,
`slides` never incurs Claude cost) makes **one full pass through steps 2-7
above, on one small test course, likely well under $1 total.** Treat this
as a loose sanity-check number, not a guarantee - a much larger test
course, a longer scope note, or a provider price change could change this
materially. If cost is a concern, start with just steps 2-5 (Brief through
Outline) before committing to the full Script sequence.
