# Voice generation (Task 14)

This document covers the voice/narration-audio layer added on top of Task 5's
script generation and Task 6/7's slide pipeline: turning a lesson's approved
script into real, downloadable, versioned MP3 narration via a text-to-speech
provider.

This document records what was implemented and which limitations are deliberate.

## How it fits with Tasks 5-7

Task 14 adds one new pipeline stage, `"voice"`, reusing the same generic
GenerationQuote/GenerationJob pipeline every other stage already uses - no
second job system, no message queue. Narration is **lesson-level**, not
per-slide:

```
Lesson -> exact approved ScriptVersion -> Voice Generation -> AudioVersion -> audio Artifact
```

Slides are **not** a prerequisite for voice generation - an `AudioVersion`
depends on its source `ScriptVersion`, never on a `SlideDeckVersion`. This
matters for the staleness cascade below: a slide-only edit must never stale
narration, and it doesn't, because nothing in the slide-edit code path ever
calls the audio-staleness function.

## Data model

`AudioVersion` (Prisma model, extended from a previously dormant/unused
model into a real, generation-pipeline-integrated one, mirroring
`SlideDeckVersion`'s conventions one stage further down the pipeline):

- `courseId` (denormalized, same convention as every other version model).
- `scriptVersionId` - the **exact** `ScriptVersion` this audio was generated
  from, pinned at generation time, never "whatever is currently approved."
- `generationJobId String? @unique` - plain pointer, no Prisma relation (same
  convention as `SlideDeckVersion.generationJobId`).
- `version Int` with `@@unique([lessonId, version])` - monotonically
  increasing per lesson, never overwritten; regeneration always creates a
  new version.
- `voiceId String?` / `voiceSettingsJson Json?` - provider-neutral: no
  provider-specific setting (e.g. ElevenLabs' `stability`/`speed`) is ever a
  dedicated column.
- `durationSeconds Int?` - **measured** from the actual returned MP3 bytes
  (see "Duration measurement" below), never guessed from word count.
- `audioArtifactId String? @unique` with a named relation to `Artifact`
  (mirroring `pptxArtifactId`/`"SlideDeckPptxArtifact"` exactly), plus
  denormalized `audioMimeType`/`audioFileSize`/`audioGeneratedAt`.
- `status StageStatus` (the same NOT_STARTED/IN_REVIEW/APPROVED/STALE/WAIVED
  lifecycle every other stage's version already uses) and `approvedAt`.

`Lesson` gained `approvedAudioVersionId String? @unique` + the relation -
the same single-explicit-pointer approval convention as
`approvedScriptVersionId`/`approvedSlideDeckVersionId`, but (per Decision 6
below) **never** a generation-readiness gate for anything downstream.

No new top-level model was introduced for the audio file itself - exactly
like a rendered presentation, generated narration is "a file attached to an
already-versioned row," represented through the existing `Artifact`/
`StorageAdapter` pattern.

## Design decisions

1. **Narration granularity**: lesson-level only. No per-slide narration, no
   slide/audio synchronization.
2. **TTS providers**: a provider-neutral `TtsProvider` abstraction,
   deliberately **parallel to**, not forced through, `providers/ai`'s
   `AiProvider` - text generation and TTS have genuinely different
   input/output/usage shapes (binary audio + character usage vs. JSON +
   token usage). `MockTtsProvider` (deterministic, no credentials) and
   `ElevenLabsTtsProvider` (real) are both registered unconditionally in
   `providers/tts/registry.ts`, selected by `TTS_PROVIDER`. No OpenAI TTS.
3. **AudioVersion model**: extends the existing dormant model (see Data
   model above) rather than introducing a competing one.
4. **Billing**: character-count-based pricing. `providers/tts/pricing.ts`
   holds a **separate** character-rate pricing table
   (`TTS_PRICING_TABLE`, keyed `"<provider>:<model>"`) from
   `providers/ai/pricing.ts`'s token-rate table, since the cost driver is
   structurally different - but both call the same, unchanged
   `usdCostToCredits()` for the final USD-to-credits conversion.
   Configured rate: **$0.04 / 1,000 input characters** for
   `elevenlabs:eleven_flash_v2_5`, sourced from ElevenLabs' published API
   pricing as of 2026-10-28 (see that file's own citation - re-verify before
   relying on this in production, since provider pricing pages change).
   The full quote -> reserve -> execute -> reconcile flow is unchanged from
   every other stage, with one new early-return branch in
   `estimateCreditsForStage` (character-based, placed before the
   real-provider-token-ceiling and flat-rate paths, since voice's cost
   driver is neither tokens nor a flat placeholder).
5. **Storage ordering**: unlike Slides (where PPTX rendering is a separate,
   non-AI, already-decoupled action), for Voice the billed TTS call and the
   durable storage write of its output are **the same step** - there is no
   decoupling point. So `voice.service.ts`'s `runVoiceGeneration` performs
   both, and is called directly from `generation.worker.ts`'s
   `runClaimedJob` **instead of** `provider.generate(...)`, strictly
   *before* the DB success transaction opens. The transaction itself
   (`handleVoiceSuccess`) does no I/O - only DB writes for the
   already-stored file's metadata. If that transaction then fails, the
   worker's catch block best-effort deletes the orphaned file via
   `storageAdapter.delete`.
6. **Approval**: optional, tracked the same way as every other stage, never
   a readiness gate for anything else.
7. **Format**: MP3 only (ElevenLabs `output_format=mp3_44100_128`); no
   format picker in the UI.
8. **Chunking**: one TTS request per lesson is the primary path.
   `chunkNarrationText` (paragraph boundary preferred, sentence-boundary
   fallback, hard-cut only as a last resort for a single over-limit
   "sentence") still computes whether normalized narration exceeds the
   request-size limit - but **as of Task 14F.1, that limit is no longer a
   single hardcoded, provider-wide constant.** It comes from
   `providers/tts/capabilities.ts`'s `getTtsModelCapability(provider, model)`,
   looked up using the `provider`/`model` **pinned to the job** (written at
   job-creation time, never the live `env.ELEVENLABS_MODEL_ID` - see "Model-
   aware request-size limits (Task 14F.1)" below). When normalized narration
   would require more than one TTS request under that model's own
   `safeMaxCharactersPerRequest`, `runVoiceGeneration` REJECTS the
   generation (a `GenerationValidationError`, surfaced as
   `FAILED_VALIDATION`) rather than sending multiple TTS requests and
   `Buffer.concat`-ing their independently-encoded MP3 responses. That
   concatenation was never actually exercised end-to-end and cannot be
   proven safe without inspecting a real provider response: a LAME-style
   encoder embeds its own ID3v2 tag and Xing/LAME info frame at the start of
   every independent encode (confirmed in `MockTtsProvider`'s own fixture),
   so naively concatenating N such buffers embeds N-1 extra header blocks
   mid-stream - which `measureMp3DurationSeconds`'s constant-bitrate,
   first-frame-sync-then-trust-the-rest formula cannot distinguish from
   real audio data, and which may not even be a well-formed MP3 at all.
   This MVP rejects oversized scripts outright instead of risking corrupt
   audio. A lesson whose narration still exceeds its model's own safe limit
   must be shortened or split into multiple lessons before generating
   audio; true long-form support (multi-request generation with a verified
   audio-assembly strategy) is intentionally deferred to a future "Task
   14F.2" - not implemented here.

### Model-aware request-size limits (Task 14F.1)

The original `MAX_TTS_REQUEST_CHARS = 4,500`
was **never a real ElevenLabs limit** - it was a Task 14C MVP placeholder,
chosen only because multi-chunk MP3 concatenation couldn't be verified safe
(see the "Chunking" point above). It was never reviewed against
ElevenLabs' actual documentation, and it caused a real production failure:
a legitimate 8,748-character `eleven_flash_v2_5` narration was rejected,
even though ElevenLabs documents that model's own per-request limit as
40,000 characters.

Task 14F.1 replaced that single constant with
`providers/tts/capabilities.ts`'s `TTS_MODEL_CAPABILITIES` table, keyed the
same way as `providers/tts/pricing.ts`'s `TTS_PRICING_TABLE`
(`"<provider>:<model>"`) and deliberately kept as its own separate table,
since request-size and cost are independent facts about a model. Currently
configured:

- `elevenlabs:eleven_flash_v2_5` - **provider documented limit: 40,000
  characters** (ElevenLabs' own published per-request ceiling for this
  model, confirmed live against https://elevenlabs.io/docs/overview/models;
  verify again before trusting it, since
  provider docs change). **Application safe limit: 39,500 characters** - a
  small, fixed 500-character safety margin below the provider's documented
  figure, to hedge against that documentation drifting slightly before
  this table's `lastVerified` date is refreshed. It is NOT a percentage
  buffer, and it is NOT reserving headroom for ElevenLabs' continuity
  fields (`previous_text`/`next_text`/`previous_request_ids`/
  `next_request_ids`) - those are documented as separate request fields
  with no stated shared budget against `text`'s own limit, so none is
  needed here. This 40,000/39,500 pair is specific to this one model -
  other ElevenLabs models have different documented limits (e.g.
  `eleven_multilingual_v2`: 10,000) and are **not** configured here, since
  Task 14 only supports `eleven_flash_v2_5` today.
- `mock:mock` - given the same 40,000/40,000 figures (no real ceiling,
  since it's a local fixture, not a network call) purely so local/dev/test
  behavior exercises the exact same "does this fit in one request" decision
  path a real `eleven_flash_v2_5` job would, with no special-case bypass
  anywhere else in the codebase.

`getTtsModelCapability(provider, model)` throws an explicit
`UnknownTtsModelCapabilityError` for any `(provider, model)` pair with no
configured entry - it never falls back to another model's limits. Adding
or changing a supported TTS model (a new `ELEVENLABS_MODEL_ID` default, a
new provider, etc.) requires adding a correspondingly sourced entry here
first, the same review discipline `pricing.ts` already requires for cost.

The lookup is always keyed by the **(provider, model) pinned to the job**
(`job.provider`/`job.model`, written once at job-creation time - the same
pinning principle already used for `voiceId` via the quote's
`costDriversJson`), never by the live `env.ELEVENLABS_MODEL_ID` at
execution time. This means a job's accept/reject behavior for a given
narration length can never silently change just because the environment's
configured model changed after that job was quoted/created.

This fix is scoped narrowly: it corrects the single-request size threshold
and makes the rejection message name the real model and its real limits.
It does **not** enable multi-request generation, MP3 concatenation,
ffmpeg, PCM/WAV assembly, or resumable chunk state - all of that remains
deferred to a future, separately-scoped task.

## Narration normalization

`voice.service.ts`'s `normalizeNarrationText` is the **one** function that
derives what gets sent to a TTS provider, used identically at quote time and
at execution time (never two subtly different paths). It is deliberately
*not* a new text-extraction implementation: it reuses the already-
established, already-tested `resolveEffectiveRichTextDoc` +
`richDocToPlainText` pair from `packages/shared`'s rich-text module (the
exact same functions the Script editor already depends on for "derive
clean, narration-safe text, excluding headings and any markup"). This means
Task 14 inherits a correct heading/Markdown/rich-text-JSON stripping for
free, rather than maintaining a second notion of "the text of a script."

## Duration measurement

`voice.service.ts`'s `measureMp3DurationSeconds` computes duration from the
**actual returned MP3 bytes** - never a words-per-minute guess (unlike
`ScriptVersion.durationSeconds`, which *is* a documented speaking-rate
estimate, because no "actual audio" exists for a script). It skips a
leading ID3v2 tag if present, reads the first MPEG frame header to recover
its bitrate, and assumes constant bitrate for the remainder of the stream -
true for ElevenLabs' fixed-bitrate `mp3_44100_128` output and for the mock
provider's own fixture. Returns `null` (never a fabricated number) if no
valid frame sync is found.

## API surface

Generic routes are reused for the actual generation lifecycle (quote,
start, status, cancel) - `POST /api/generation/courses/:courseId/quotes`
and `.../jobs` with `stage: "voice"`. Voice-specific routes
(`voice.routes.ts`) cover only what the generic routes can't represent:

- `GET /api/voice/capabilities` - the current provider's voice catalog and
  supported controls (Decision 2's capability model: the frontend never
  hardcodes ElevenLabs-specific controls).
- `GET .../lessons/:lessonId/audio[/current|/:versionId]` - list/get.
- `POST .../audio/:versionId/approve`.
- `GET .../audio/[current|:versionId]/download` - streams the stored MP3.

## Frontend

`LessonAudioPanel` (added to the Lesson Workspace, alongside the existing
Script/Slides panels) follows the same self-sufficient-panel shape as
`LessonSlideDeckPanel`: it owns its own readiness gate (an approved/waived
`ScriptVersion`, read via the existing `useScriptVersions` hook - no new
endpoint needed for that), reuses `useStartGeneration`/`GenerationJobStatus`
unchanged for the quote -> job -> poll flow, and shows the backend-computed
credit estimate via `requestQuote`/`confirmQuote` before any credits are
reserved. Voice selection and provider-specific controls are driven entirely
by the `/api/voice/capabilities` response - never hardcoded.

## Known, non-blocking limitations

- **ElevenLabs' billed-character count is not exposed in its
  text-to-speech response** (that endpoint returns raw audio bytes, not
  JSON) - confirmed. `ElevenLabsTtsProvider`
  therefore reports `input.text.length` as the actual usage, which should
  be exact for an unchunked request, but this is a documented assumption,
  not a value ElevenLabs itself confirmed. If ElevenLabs' own billed count
  ever diverges from a local character count (for example, due to a future
  API-side normalization), that divergence is currently invisible here.
- **This milestone was not exercised against the real ElevenLabs API.**
  `ElevenLabsTtsProvider`'s request/response mapping is built directly from
  ElevenLabs' current official API reference, with the SDK/HTTP boundary
  mocked in tests (never a live call), but it has not been run against a
  real `ELEVENLABS_API_KEY`. Verify it against one before depending on it
  in production.
- **No pronunciation-dictionary UI.** The provider-level architecture
  (`TtsGenerateInput`) can carry whatever additional structured input a
  future pronunciation feature would need without a breaking change, but
  no UI for creating/editing pronunciation entries exists, and none was
  required by the current product spec.

## Task 14E: 20-30+ voice catalog, gender metadata, and free preview

Task 14 shipped with a 2-voice mock catalog and no preview. Task 14E
expanded the catalog (both real-provider and mock) to 20-30+ voices with
honest metadata, and added a free, pre-generation voice preview. This
section documents what changed and the guarantees it relies on.

### Catalog architecture

```
ElevenLabsTtsProvider.listVoices() / MockTtsProvider.listVoices()
  -> TtsVoiceCatalogEntry[]              (providers/tts/types.ts, backend-internal)
  -> voice.service.ts: toWireVoiceCatalogEntry()
  -> VoiceCatalogEntry[]                 (packages/shared/src/schemas/voice.ts, the wire shape)
  -> GET /api/voice/capabilities
  -> frontend: VoiceSelector in LessonAudioPanel.tsx
```

The backend/provider layer is the source of truth. The frontend never
hardcodes a voice list, an ElevenLabs voice ID, or a count - it renders
whatever `capabilities.voices` returns, however many entries that is.

### Real vs. mock voice catalogs

- **ElevenLabsTtsProvider** calls the modern, paginated `GET /v2/voices`
  search endpoint (`page_size` up to 100, `has_more`/`next_page_token`),
  **not** the legacy, unpaginated `GET /v1/voices`, which ElevenLabs'
  own documentation says "stops working once a workspace exceeds 500
  voices." `listVoices()` follows pagination to completion (bounded by
  `ELEVENLABS_VOICE_CATALOG_PAGE_LIMIT` as a hard safety ceiling, not a
  product-intended cap) so an account with more than 30 suitable voices
  is not arbitrarily truncated.
- **MockTtsProvider** ships 24 deterministic fixture voices (12 female,
  12 male: `mock-female-01`..`12`, `mock-male-01`..`12`), each with a
  natural display name (Rachel, James, Priya, Marcus, ...) plus a mock
  category/accent/description, defined entirely in
  `mockTtsProvider.ts`. These are clearly MOCK fixtures, never presented
  or labeled as ElevenLabs data. IDs are deterministic but never shown
  to users - only `name`/metadata render in the UI.

### Metadata semantics

`VoiceCatalogEntry` (`packages/shared/src/schemas/voice.ts`): `voiceId`,
`name`, `gender` (`"female" | "male" | "unspecified"`), `description`,
`category`, `accent`, `language` (all nullable), `previewAvailable`
(boolean).

**Gender is never inferred from a voice's name.** For ElevenLabs,
`gender`/`accent`/`language` live inside that voice's `labels` map (not
top-level), with no guaranteed key set. Normalization
(`elevenLabsProvider.ts`'s `toTtsVoiceCatalogEntry`) reads
`labels.gender`, trims and lowercases it, and maps it to `"female"` or
`"male"` **only** on an exact match; anything else - missing, empty, or
any other value (`"nonbinary"`, a typo, etc.) - becomes `"unspecified"`.
The UI degrades honestly: when every voice in a catalog is
`"unspecified"`, the Female/Male filter chips are not rendered at all
(there is nothing real to filter by), and no gender badge is shown next
to an unspecified voice's name.

### Preview architecture

One provider-neutral backend route regardless of which provider is
configured:

```
GET /api/voice/voices/:voiceId/preview   (requireAuth, same cookie session as every other voice route)
```

Internally this resolves to a `TtsVoicePreview` discriminated union:

- `{ kind: "redirect", url }` - **ElevenLabs**: the provider's own
  `preview_url` for that voice (fetched via a lightweight single-voice
  `GET /v1/voices/{voice_id}` lookup, confirmed as current/non-legacy).
  The handler does a plain HTTP 302 redirect to that URL.
- `{ kind: "stream", audio, mimeType }` - **Mock**: streams the exact
  same pre-existing silent-MP3 fixture `generate()` already uses - no
  duplicated binary fixtures, no network call.
- `{ kind: "unavailable" }` - a real voice with no `preview_url`, or an
  unrecognized `voiceId`. This path **never** falls back to calling
  ElevenLabs' billed text-to-speech endpoint to synthesize a preview.
  That code path simply does not exist in this implementation; if
  reusable samples ever stop being sufficient for some voices, that is a
  product/billing decision to make explicitly before writing it, not a
  silent fallback.

The wire-level `VoiceCatalogEntry.previewAvailable` is a boolean only -
the frontend never receives ElevenLabs' raw `preview_url`. It builds the
one canonical preview URL itself via `getVoicePreviewUrl(voiceId)`
(`useVoice.ts`), mirroring the existing `getAudioDownloadUrl` convention,
and never branches on which provider is active.

### Why previews are free

A provider-supplied, reusable sample (ElevenLabs' `preview_url`, or the
mock provider's static fixture) is never generated on demand - it is
either pre-existing provider content or a local fixture already paid
for by nothing. Clicking "Preview voice" therefore costs this
application nothing beyond the HTTP request itself: no TTS call is
issued, no `GenerationQuote` or `GenerationJob` row is created, no
character usage is recorded, and no credits are reserved or charged.
This is enforced by construction (`voice.service.ts`'s `getVoicePreview`
calls only the capability provider's `getVoicePreview` method - never
`TtsProvider.generate`, `requestQuote`, or `createGenerationJob`) and
verified by tests (`tests/voice.test.ts`) that assert previewing a voice
leaves `GenerationQuote`/`GenerationJob`/`AudioVersion`/`Artifact`
tables and the credit ledger completely untouched.

### Security behavior

`ELEVENLABS_API_KEY` is used only for this backend's own server-side
calls to ElevenLabs (`/v2/voices`, `/v1/voices/{id}`) and is never sent
to, or needed by, the browser. ElevenLabs' `preview_url` is a plain,
unauthenticated public Google Cloud Storage link - once the backend's
302 redirect points the browser at it, the browser fetches it directly
with no credential ever changing hands and no extra bandwidth cost to
this application's own server. The one route that does need an app-level
credential (the backend's own `requireAuth` session cookie) still gates
it - preview is not an open, unauthenticated proxy.

### Billing boundary

Full lesson narration is unchanged: character-based pricing through
`GenerationQuote -> reserveCredits -> GenerationJob -> reconciliation`,
exactly as before Task 14E (see "Design
decisions" above). Preview playback is structurally outside that pipeline -
see "Why previews are free" above for the enforcement and test
coverage.

### Selected voice -> quote -> generation pinning

The voiceId a user had selected when they requested a quote is the
voiceId that generation actually uses, even if the UI's voice selector
is later changed before the quote is confirmed. This is guaranteed by
the existing architecture, not something Task 14E had to add:

1. `estimateCreditsForStage` resolves `stageInput.voiceId` once, at
   quote-creation time, and embeds it under
   `GenerationQuote.costDriversJson.stageInput.voiceId`.
2. `createGenerationJob`'s request body accepts only `{ quoteId,
   idempotencyKey }` (`createGenerationJobInputSchema`) - there is no
   field for a client to supply a fresh `stageInput` at job-creation
   time, so even a buggy or hostile client sending one has it silently
   dropped.
3. `createGenerationJob` copies `quote.costDriversJson` verbatim into
   `GenerationJob.inputSnapshot` (`generation.service.ts`).
4. `runVoiceGeneration`/`handleVoiceSuccess` read `voiceId` from that
   exact same nested path (`inputSnapshot.stageInput.voiceId`) and
   persist it onto the created `AudioVersion`.

A regression test in `tests/voice.test.ts` ("pins full narration to the
voiceId the quote was created with, even if the job-creation request
also sends a different voiceId") exercises this directly: it requests a
quote for one voice, then POSTs to the job-creation endpoint with an
extra, conflicting `stageInput.voiceId` in the body, and asserts the
resulting `AudioVersion.voiceId` still matches the quote's original
voice.

### Behavior when a provider supplies fewer than 20 voices

The 20-30+ target is a product goal for the configured provider's
catalog, not an architectural floor. If a real ElevenLabs account
exposes fewer suitable voices, `listVoices()` returns however many
voices actually exist, the capability endpoint reports that catalog
as-is, and the frontend renders it correctly whatever its size - down
to zero (`VoiceSelector` shows "No voices available" with no crash) or
one. Nothing in the UI assumes a minimum count.

### Behavior for missing gender/preview metadata

- **Missing/unrecognized gender** -> `"unspecified"`. Never inferred
  from the name. The gender filter chips disappear entirely when no
  voice in the catalog has a known gender, and per-row gender badges are
  omitted for unspecified voices.
- **Missing preview** (`previewUrl: null` from the provider, surfaced as
  `previewAvailable: false` on the wire) -> the selected-voice card shows
  "No preview available for this voice" instead of a Preview button; no
  attempt to synthesize one is ever made.

### Task 14E.4: the mock preview fixture must be audible

A real Windows/browser manual smoke test (after Task 14E.3's automated
tests were already green) found that clicking "Preview voice" for a mock
voice produced a valid, playable response with **no audible sound**. Root
cause: `MockTtsProvider.getVoicePreview` was reusing `generate()`'s
`SILENT_MP3_FIXTURE_BASE64` fixture - correct for `generate()`'s own
tests (which only assert the bytes are a well-formed, decodable MP3 and
never actually listen to it), but not an acceptable manual preview
experience, since the whole point of Task 14E.4's requirement is "a user
clicking Preview must hear something."

Fix: `mockTtsProvider.ts` now has a second, dedicated
`AUDIBLE_PREVIEW_FIXTURE_BASE64` fixture - a short (0.35s), deterministic
523.25Hz (C5) sine-wave chime tone with a brief fade-in/out, encoded as a
plain 16-bit PCM mono WAV (`audio/wav`). It is not speech, not
copyrighted, and small enough to keep committed in the repo.
`getVoicePreview` serves this fixture for every mock voice; `generate()`
is untouched and still uses the silent MP3 fixture, since nothing in the
generation pipeline's own tests needs it to be audible. A backend
regression test (`ttsProviders.test.ts`, "the mock voice preview fixture
is genuinely audible, not silent") parses the WAV's actual PCM samples
and asserts a real, non-trivial amplitude, so a future accidental
reversion to a silent fixture fails immediately rather than only
surfacing again in a manual browser test. Nothing about the preview
contract requires MP3 specifically - `TtsVoicePreview`'s `stream` variant
already carries its own `mimeType`, and the real ElevenLabs preview path
(a 302 redirect to that provider's own `preview_url`) is unaffected by
this change.
