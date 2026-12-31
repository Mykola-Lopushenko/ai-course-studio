# Video generation foundation (Task 15A)

This document covers the backend/domain **foundation** for lesson video
generation, built on top of Task 6/7's slide pipeline and Task 14's voice
pipeline. It deliberately does **not** cover real video rendering - see
"What's deferred to Task 15B+" below.

## Architecture

Video is **lesson-level**, mirroring slides and audio, and depends on
BOTH of them rather than on the script directly:

```
Lesson -> approved SlideDeckVersion ─┐
                                      ├─> Video Generation -> VideoVersion -> video Artifact (.mp4)
Lesson -> approved AudioVersion ─────┘
```

This is a deliberate architecture decision: a `VideoVersion`
already existed as a dormant Prisma model with exactly this
`deckVersionId`/`audioVersionId` shape, and that
design was preserved rather than replaced with per-slide video
assets. There is no per-slide `VideoVersion`, no per-slide rendering, and
no per-slide audio - one lesson has at most one "current" video, assembled
from its one current slide deck and its one current audio track.

Reuses the same generic GenerationQuote/GenerationJob pipeline every other
stage already uses (stage: `"video"`) - no second job system, no bespoke
rendering-job table.

## Readiness

A lesson is ready for video generation only when it has **both**:

1. An approved-or-waived SlideDeckVersion (`Lesson.approvedSlideDeckVersionId`
   points at a row whose `status` is `APPROVED` or `WAIVED`).
2. An approved-or-waived AudioVersion (`Lesson.approvedAudioVersionId`
   points at a row whose `status` is `APPROVED` or `WAIVED`).

See `video.service.ts`'s `isVideoGenerationReady`, which mirrors
`slides.service.ts`'s `isSlideGenerationReady` / `voice.service.ts`'s
`isVoiceGenerationReady` exactly, just checking two upstream pointers
instead of one.

## Data model

`VideoVersion` (Prisma model, activated from a previously dormant/unused
model into a real, generation-pipeline-integrated one, mirroring
`SlideDeckVersion`/`AudioVersion`'s conventions):

- `courseId` (denormalized, same convention as every other version model).
- `deckVersionId` / `audioVersionId` - the **exact** `SlideDeckVersion` and
  `AudioVersion` this video was rendered from, pinned at generation time,
  never "whatever is currently approved."
- `generationJobId String? @unique` - plain pointer, same convention as
  `SlideDeckVersion.generationJobId` / `AudioVersion.generationJobId`.
- `version Int` with `@@unique([lessonId, version])` - monotonically
  increasing per lesson, never overwritten or reused.
- `settingsJson Json?` - unused in Task 15A (no resolution/transitions/
  watermark settings exist yet); present so a future settings field
  doesn't need a schema change.
- `videoArtifactId String? @unique` with a named relation to `Artifact`
  (renamed from the original dormant model's generic `artifactId`, mirroring
  `pptxArtifactId`/`audioArtifactId`), plus denormalized
  `videoMimeType`/`videoFileSize`/`videoGeneratedAt`.
- `durationSeconds Int?` - for Task 15A's `MockVideoRenderer`, this is the
  pinned `AudioVersion`'s own measured duration (a lesson's video runs as
  long as its narration). Task 15B's real renderer will measure this from
  the actual rendered file instead.
- `status StageStatus` (the same NOT_STARTED/IN_REVIEW/APPROVED/STALE/WAIVED
  lifecycle every other stage's version already uses) and `approvedAt`.

`Lesson` gained `approvedVideoVersionId String? @unique` + the relation -
the same single-explicit-pointer approval convention as
`approvedSlideDeckVersionId`/`approvedAudioVersionId`, and (mirroring
`approvedAudioVersionId`) **never** a generation-readiness gate for
anything downstream - there is nothing downstream of video yet.

## MockVideoRenderer (Task 15A)

`providers/video/` defines a `VideoRenderer` interface (mirroring
`PresentationProvider`/`AiProvider`) with a single Task 15A implementation,
`MockVideoRenderer`. It invokes **no external process** - no ffmpeg, no
ffprobe, no LibreOffice, no Chromium/Playwright/Puppeteer - and returns a
small, deterministic fixture buffer (never a real, decodable MP4) so the
storage-write/Artifact/VideoVersion/download path can be exercised for
real, with a real file of a real, predictable size, without any real video
tooling. Task 15B's real renderer (real FFmpeg/slide-rasterization-backed)
will implement the same `VideoRenderer` interface without changing
`video.service.ts` or its API contract - see `providers/video/registry.ts`.

## Staleness

Staleness is **targeted and dependency-based**, never a broad invalidation:

- Approving a new SlideDeckVersion stales only the VideoVersion(s) whose
  `deckVersionId` pointed at the version it superseded
  (`staleVideosForDeckVersions`, called from `slides.service.ts`'s
  `approveSlideDeckVersion`).
- Approving a new AudioVersion stales only the VideoVersion(s) whose
  `audioVersionId` pointed at the version it superseded
  (`staleVideosForAudioVersions`, called from `voice.service.ts`'s
  `approveAudioVersion`).

There is **no** direct "script changed => video stale" cascade: a script
change already transitively stales slides/audio (Task 6/14's existing
cascades), and a video's own staleness - keyed to the exact deck/audio
version ids it is pinned to - naturally follows once a NEW deck or audio
version is subsequently approved and supersedes the one the video was
pinned to. Adding a second, direct script-triggered cascade would risk
double-staling or staling a video whose pinned dependencies haven't
actually changed.

## Job snapshot pinning

`buildVideoInputSnapshot` resolves `deckVersionId`/`audioVersionId` from
the lesson's approved pointers **once**, at quote-creation time, and that
snapshot is copied verbatim into `GenerationJob.inputSnapshot` - a later
change to `Lesson.approved(SlideDeck|Audio)VersionId` can never silently
retarget an already-created job. `runVideoGeneration` revalidates both
pinned dependencies still exist and are not `STALE` at execution time
(mirroring `runVoiceGeneration`'s own revalidation of its pinned
`scriptVersionId`) - this is what makes a dependency going stale *between*
job creation and execution fail the job cleanly (`FAILED_VALIDATION`, full
reservation release, no charge) rather than silently rendering against a
superseded version.

## Billing: video pricing is an open product decision

Video could be charged by rendered duration, possibly by resolution, but
**no concrete video credit price has been decided**. `video.service.ts`'s
`VIDEO_CREDITS_PLACEHOLDER_PENDING_PRICING_DECISION` is the one, clearly
named, single-call-site placeholder for that decision - never silently
reusing voice's per-character pricing table (a genuinely different cost
driver) and never scattered as inline numbers elsewhere. Replacing this
one constant (and the real-usage computation it would be replaced by, once
Task 15B's real renderer exists and a price is decided) is the whole
change needed once that product decision is made. No resolution tiers
exist yet.

## Download / streaming

Video downloads reuse Task 14G's HTTP Range/seeking implementation,
extracted into a shared `lib/http/rangeDownload.ts` helper
(`parseByteRange`, `RangeNotSatisfiableError`, `sendRangeableDownload`,
`sendRangeNotSatisfiable`) rather than duplicated - `voice.service.ts`/
`voice.controller.ts` now import from there too, with no change in
behavior. Ordinary GET -> 200, `Accept-Ranges: bytes` always advertised,
a valid `Range` -> 206 + `Content-Range`, an out-of-range `Range` -> 416 +
`Content-Range: bytes */<total>`, a malformed `Range` is safely ignored
(full file as 200) - identical semantics for both audio and video.

## What's deferred to Task 15B+

Deliberately **not** implemented in Task 15A: real FFmpeg invocation,
`ffprobe`, slide rasterization/PPTX-to-image rendering, any A/V muxing,
ElevenLabs timestamp/alignment data, per-slide audio or per-slide video
assets, estimated or real slide timing, captions (`.srt`/`.vtt` or
burned-in), resolution selection, transitions, watermarking, and all
frontend video UI (no `LessonVideoPanel`, no `<video>` player, no video
hooks). These are Task 15B (real rendering) through 15D (captions/polish).

## Task 15B.1: real-rendering prerequisite infrastructure

Task 15B.1 adds reusable, independently-tested infrastructure that Task
15B.2 (slide rasterization), 15B.3 (ffprobe-based validation), and 15B.4
(FFmpeg encoding) will build on. **It does not implement any real video
rendering** - `MockVideoRenderer` (above) remains the only `VideoRenderer`
in `providers/video/registry.ts`'s default selection; this section's
pieces are not wired into the generation worker at all yet.

### Required external binaries (for Task 15B.2+, NOT required today)

The approved Task 15B rendering pipeline will need:

- **ffmpeg** / **ffprobe** - video encoding and media validation.
- **soffice** (LibreOffice, headless) - rasterizing the real generated
  `.pptx` to PDF.
- **pdftoppm** (part of Poppler) - converting that PDF's pages to PNG
  slide images.

None of these are required to run the backend today - `npm run
dev`/`npm start`/`npm test` all work with none of them installed, because
Task 15A's `MockVideoRenderer` invokes no external process at all.

**Windows installation** (for local development ahead of Task 15B.4):

```powershell
winget install Gyan.FFmpeg
winget install TheDocumentFoundation.LibreOffice
```

(Poppler/`pdftoppm` has no first-party `winget` package as of this
writing - see the Poppler-for-Windows release page, or install via a
package manager such as Chocolatey/Scoop if preferred. Confirm this with
the actual install before Task 15B.4 if planning to render real video
locally on Windows.)

**Linux installation** (containers/CI, once Task 15B needs them there):

```bash
apt-get install ffmpeg libreoffice-impress poppler-utils
```

(`libreoffice-impress` rather than the full `libreoffice` metapackage
keeps the install smaller - it alone is sufficient for headless PPTX ->
PDF conversion. `poppler-utils` provides `pdftoppm`.)

### Checking whether prerequisites are installed

A dev/operator CLI checks all four tools and prints a human-readable
report:

```bash
# from apps/backend
npm run video:check-prerequisites

# from the repo root
npm run video:check-prerequisites --workspace=apps/backend
```

Exits 0 if every tool is available, 1 otherwise. This is never run
automatically at backend startup (see
`lib/video/binaryCheck.ts`'s own doc comment) - it is an explicit,
on-demand diagnostic. An operator can point it at a non-PATH install via
`FFMPEG_PATH`/`FFPROBE_PATH`/`SOFFICE_PATH`/`PDFTOPPM_PATH` environment
variables (deliberately NOT added to `config/env.ts`'s schema - these are
optional discovery hints, not required configuration).

### New infrastructure modules

- **`lib/process/processRunner.ts`** - `runProcess(options)`: safe
  external-process execution. Argument-array only (never a shell string,
  never `exec`), a configurable timeout with a graceful-then-forceful
  termination sequence, bounded stdout/stderr capture (oldest bytes
  dropped first, so the retained text is always the most recent "tail"),
  and an optional `AbortSignal` for external cancellation. **Windows
  process-tree termination is explicitly NOT guaranteed** - see that
  file's own doc comment on `terminateProcessTree`: a program that spawns
  its own descendants (LibreOffice's launcher is a documented example) may
  leave orphans on Windows, where there is no process-group kill available
  from Node; a best-effort `taskkill /T` is used as a improvement, but it
  has its own documented race and is not a guarantee. On POSIX, the child
  is spawned into its own process group so the whole group can be
  signaled in one call.

- **`lib/video/binaryCheck.ts`** - `checkVideoTool`/`checkAllVideoTools`:
  the availability checker described above. Distinguishes "not installed
  / cannot be launched" from "ran but exited unsuccessfully" from "ran but
  never responded (timed out)".

- **`lib/video/tempWorkspace.ts`** - `withTempWorkspace(fn)`: gives `fn` a
  fresh, uniquely-named (never user-content-derived) temporary directory,
  guaranteed to be removed in a `finally` block regardless of how `fn`
  settles (success, throw, or a composed `runProcess` timeout/abort
  rejection propagating through it). `VideoWorkspace.resolve(relativePath)`
  is the only sanctioned way to build a path inside the workspace - it
  rejects any path that would resolve outside the workspace root.

- **`lib/storage/StorageAdapter.ts` / `LocalFilesystemStorageAdapter.ts`**
  - new `putFile(sourcePath, suggestedName): Promise<string>`, alongside
  the existing, UNCHANGED `put(buffer, suggestedName)`. Streams the source
  file into storage without ever holding the whole file in a Node Buffer;
  writes to a temp file in the SAME directory as the final destination
  first, then atomically renames into place (same-filesystem rename is
  guaranteed atomic), so a reader never observes a partially-written
  file and a failed copy never leaves a completed-looking artifact behind
  (the temp file is removed on any failure). Every existing `put`/`get`/
  `getRange`/`delete` caller (voice, slides, sources, video) is unaffected.

- **`lib/storage/streamingChecksum.ts`** - `computeFileChecksum(filePath)`:
  a streaming sha256 + byte-count pass over a file on disk, producing the
  exact same digest format as `video.service.ts`'s existing
  `createHash("sha256").update(buffer).digest("hex")` pattern - the
  file-backed counterpart Task 15B.4 will use once it starts calling
  `putFile` instead of `put` for a real rendered MP4.

### Running this task's tests

```bash
# from apps/backend
npx vitest run tests/processRunner.test.ts tests/binaryCheck.test.ts tests/tempWorkspace.test.ts tests/storage.test.ts
```

None of these test files require ffmpeg/ffprobe/soffice/pdftoppm to be
installed - `processRunner.test.ts` and `binaryCheck.test.ts` exercise
their logic exclusively against small, deterministic Node-spawned helper
scripts.

### What remains mock-only after this task

Still exactly what `docs/video-generation.md`'s "What's deferred to Task
15B+" section above already says: no slide rasterization, no FFmpeg
invocation, no A/V muxing, no real `VideoRenderer` other than
`MockVideoRenderer`. Task 15B.1 only adds the SUPPORTING infrastructure
those later steps will use - it does not change what `videoRenderer`
(the process-wide default in `providers/video/registry.ts`) resolves to,
and no video job executes any of this task's new code yet.

## Task 15B.2: real PPTX slide rasterization

Adds a real rasterization pipeline under `apps/backend/src/lib/video/`:

- `rasterizePptx.ts` - top-level orchestration: `rasterizePptx(pptxPath, workspace, options)`.
  Validates the input is a real, non-empty ZIP/.pptx, converts it to PDF,
  converts the PDF to one PNG per page, and validates slide count/ordering
  against `options.expectedSlideCount` when the caller supplies it.
- `libreOfficeConvert.ts` - PPTX -> PDF via headless `soffice`, with an
  isolated `-env:UserInstallation` profile per call (correctly
  URL-encoded, Windows- and Linux-safe) and a real-PDF-signature check
  (LibreOffice's own exit code does NOT reliably signal invalid input -
  see that file's own doc comment for the observed behavior).
  **Profile location (Task 15B.5B):** each call creates its own SHORT,
  unique profile at `<os.tmpdir()>/lo-XXXXXX/profile` (`mkdtemp`) and
  always removes it in `finally` (success, non-zero exit, timeout, spawn
  failure, missing/invalid PDF, unexpected error); cleanup failures are
  logged and never mask the original error. A caller-supplied
  `profileDir` is still honored and never deleted. Why: on the affected
  Windows installs `soffice` crashed natively (exit `3221226505` =
  `0xC0000409`, empty stdout/stderr) when the `-env:UserInstallation`
  path was long (~150 chars, the old
  `<tmp>\ai-course-builder-video-<uuid>-xxxxxx\lo-profiles\<uuid>`
  layout) and succeeded with short ones (44-58 chars), independent of
  nesting depth and of the PPTX/PDF path lengths (controlled diagnostics
  in `renderRealVideo.envIsolation.diagnostic.test.ts`, gated by
  `RUN_ENV_ISOLATION_DIAGNOSTIC=1`). The exact failure threshold and the
  underlying LibreOffice defect are NOT established, so no limit is
  enforced; failure diagnostics only report the profile path length. If
  the system temp directory itself is unusually long, set
  `SOFFICE_PROFILE_ROOT` to a short existing-or-creatable directory.
- `pdfToPngConvert.ts` - PDF -> PNG via `pdftoppm`, targeting 1920x1080
  for 16:9 slides via `-scale-to-x`/`-scale-to-y`. Output filenames are
  parsed for their NUMERIC page suffix (`parsePageNumber`), never sorted
  lexicographically, so a 10+ slide deck is never reordered.
- `pngDimensions.ts` / `pngContentCheck.ts` - dependency-free PNG header
  parsing (exact pixel dimensions) and a crude "is this flat/blank"
  pixel-content check, used by this task's own real-media integration
  tests. Neither is a general-purpose image library and neither proves
  PowerPoint-level visual fidelity - see rasterizePptx.ts's own "Known
  limitations" note.
- `rasterizationErrors.ts` - ~14 named, caller-safe error types (no raw
  paths/process output in any `message`) covering every failure mode this
  task names (missing binaries, timeouts, invalid/missing PDF or PNGs,
  slide-count mismatch, bad dimensions, cancellation).
- `streamToFile.ts` - small helper to land a `StorageAdapter.get()` stream
  on disk before rasterization (LibreOffice needs a real file path).

`slides.service.ts` adds `getSlideDeckPptxForRasterization` - reuses an
already-rendered PPTX `Artifact` for the pinned `SlideDeckVersion` when
one exists, and otherwise renders exactly once through the EXISTING
`renderSlideDeckVersionRow` (Task 7, deterministic, non-AI) path. Never
substitutes a different version, never touches `slideJson`, never calls
AI generation.

Known limitation (not concealed): LibreOffice Impress's rendering of a
.pptx is not pixel-identical to Microsoft PowerPoint's (font substitution
and minor spacing differences are expected). This task's validation
(slide count/order, real image dimensions, non-corrupt files, and a
crude non-blank check in its own integration tests) establishes that
rasterization ran correctly and produced real content - not pixel
fidelity to PowerPoint itself.

Real-media integration tests (`tests/rasterizePptx.integration.test.ts`)
generate an actual .pptx via the existing `pptxGenJsPresentationProvider`
and convert it with real `soffice`/`pdftoppm`. They self-report as
skipped/BLOCKED (with a console warning, not a silent pass) if either
binary is unavailable - see `tests/rasterizePptx.test.ts` for the
subprocess-mocked unit tests (error mapping, argument/URI construction,
PNG header/content parsing, slide-count/ordering logic).

### Windows verification commands

```bash
# from apps/backend
npx vitest run tests/rasterizePptx.test.ts tests/rasterizePptx.integration.test.ts
```

The integration test file needs real `soffice`/`pdftoppm` on PATH (or
`SOFFICE_PATH`/`PDFTOPPM_PATH`) to actually exercise the real-media
scenarios; otherwise it reports BLOCKED rather than a false pass.

## Task 15B.3: slide timing and audio alignment

Adds a deterministic slide-timing-plan calculation under
`apps/backend/src/lib/video/`, consuming the real rasterization pipeline
from Task 15B.2 and the existing audio/script/slide data - without
assembling any video yet (FFmpeg assembly remains Task 15B.4's job).

### Real audio duration (ffprobe)

- `probeAudioDuration.ts` measures the ACTUAL narration duration with
  real `ffprobe`, through the Task 15B.1 process runner (array-based
  args, never a shell string). `probeAudioDurationSeconds(filePath,
  options?)` is the low-level, file-path-based primitive;
  `probeStoredAudioDuration(audioStream, workspace, options?)` is the
  integration point real callers use - it lands a `StorageAdapter.get()`
  stream on disk inside a caller-supplied `VideoWorkspace` first (ffprobe
  needs a real file, not a stream), then probes that file. This function
  takes a plain Node `Readable`, never a storage key or adapter instance,
  so it works unmodified against any current or future `StorageAdapter`
  implementation (local filesystem today; not assumed to stay that way).
- This is a **new, independent, ffprobe-measured value** -
  `AudioVersion.durationSeconds` (see `voice.service.ts`'s
  `measureMp3DurationSeconds`) is a real-bytes-derived but still
  APPROXIMATE value: it reads the first MPEG frame header and assumes
  constant bitrate for the whole file, rounded to whole seconds. Per this
  task's own explicit requirement, slide timing NEVER uses
  `AudioVersion.durationSeconds` as its authoritative duration - it
  always re-measures the real audio artifact with `ffprobe`, and never
  silently falls back to the stored estimate if `ffprobe` fails.
- ffprobe's own JSON output is parsed and validated: the audio stream's
  own `duration` field is preferred over the container-level
  `format.duration` (used only as a fallback - e.g. for a stream whose
  own duration ffprobe reports as `"N/A"`). A missing, non-finite, zero,
  or negative value is rejected (`InvalidAudioDurationError`), as is
  non-JSON stdout (`MalformedFfprobeOutputError`). `ffprobe`'s own exit
  code is the primary "this media is invalid/unreadable" signal
  (confirmed empirically: both a missing file and a non-media file exit
  non-zero) and is distinguished from a malformed-JSON parse failure,
  a missing binary (`MissingFfprobeError`), a timeout
  (`FfprobeTimeoutError`), and cancellation (`AudioProbeCancelledError`).
  No schema or persistence change was needed to introduce this - the
  probed value is computed fresh at timing-plan time and never written
  back onto `AudioVersion`.

### Timing-plan data contract and precision policy

- `slideTimingPlan.ts` exports `SlideTiming{slideIndex, startSeconds,
  endSeconds, durationSeconds}` and `SlideTimingPlan{audioDurationSeconds,
  totalDurationSeconds, slides, minimumDurationRelaxed}`.
- **Precision policy**: all allocation math is done in **integer
  milliseconds internally** (never accumulated floating-point seconds),
  using a largest-remainder apportionment method - each slide's exact
  proportional share is floored, and the few leftover milliseconds are
  handed to the slides with the largest fractional remainders
  (deterministic tie-break by lowest slide index). This guarantees the
  sum of all slide durations is **exactly** the total audio duration (to
  the millisecond), with no independent-per-slide-rounding drift. Only
  the final `SlideTiming` values are converted back to seconds.
- Invariants enforced on every output: stable ascending slide order
  (the input is defensively re-sorted by `slideIndex` regardless of the
  order it arrives in - never trusted from a caller), no negative or
  zero durations for a feasible input, no overlaps, no gaps (slide `i`'s
  `endSeconds` is exactly slide `i+1`'s `startSeconds`), the first slide
  starts at `0`, and the last slide's `endSeconds` exactly equals the
  measured audio duration. Identical input always produces identical
  output (no randomness, no wall-clock dependency).

### Script-to-slide alignment

- `computeSlideWeightsFromScript(slides, sections)` derives a per-slide
  WEIGHT from the existing `Slide.mapping.scriptSectionId` /
  `ScriptSection.content` word count - more narration text mapped to a
  slide gives it proportionally more screen time. Investigated cases and
  how each is handled:
  - One section -> one slide: weight = that section's word count.
  - One section -> multiple slides (several slides share the same
    `scriptSectionId`): the section's weight is split EVENLY across
    those slides.
  - A slide with no mapping, or a mapping pointing at a section id not
    present in the script: weight `0` for that slide (falls back to the
    minimum-duration/equal-split machinery below, never to a crash).
  - An empty or whitespace-only section's content: weight `0`.
  - No section metadata at all (script has text but no `sections`):
    every slide gets weight `0`, and the deterministic fallback below
    applies to the whole deck.
  - A single-slide deck, and a large (12+ slide) deck: both handled by
    the same general proportional-allocation algorithm; a single slide
    simply gets the whole audio duration.
  - **Multiple sections -> one slide**: investigated and found NOT
    representable under the current schema - `Slide.mapping` (see
    `packages/shared`'s `slideScriptMappingSchema`) is a single object
    (`{scriptVersionId, scriptSectionId, excerpt?}`), not an array, so a
    slide cannot reference more than one section today. This is
    documented here as an investigated finding, not invented as new
    mapping behavior.
- **Deterministic fallback**: when every slide's weight is `0` (no
  usable script/section mapping anywhere), the audio is split EQUALLY
  across all slides, still obeying every invariant above (still exactly
  sums to the total duration, still deterministic).
- This is explicitly **estimated slide pacing aligned to the actual
  total audio duration**, never word-level or sentence-level
  synchronization. No forced alignment, speech-to-text, or other AI
  provider is used or introduced - only a lesson-level audio duration and
  slide/script text-length metadata that already exists in this
  codebase.

### Minimum slide duration and short audio

- `DEFAULT_MINIMUM_SLIDE_DURATION_SECONDS = 1.5` is a conservative,
  documented default chosen for this implementation.
- Enforcement uses a water-filling algorithm: any slide whose
  proportional share would fall below the minimum is clamped up to the
  minimum and removed from further proportional allocation; the
  remaining budget is reallocated proportionally among the remaining
  slides; this repeats until stable. This is mathematically guaranteed to
  converge and to sum exactly to the total duration whenever
  `slideCount * minimumSeconds <= audioDurationSeconds` (feasible).
- When the minimum is mathematically **infeasible** for the given audio
  length (e.g. 10 slides at a 3s minimum against only 5s of audio), the
  plan falls back to an exact equal split across all slides instead -
  every slide still gets a strictly positive duration, and
  `minimumDurationRelaxed: true` is set on the returned plan so a caller
  (and Task 15B.4) can tell the two cases apart. This policy is a
  documented choice: **never silently produce an invalid (zero-duration
  or gapped) timing plan** - infeasibility is handled explicitly, never
  by crashing or by producing a plan that violates the stated invariants.
- Explicit validation (not swallowed, not silently coerced) rejects:
  zero slides (`EmptySlideDeckError`), zero/negative/`NaN`/`Infinity`
  audio duration (`InvalidTimingAudioDurationError`), a non-positive or
  non-integer slide index (`InvalidSlideIndexError`), and a duplicate
  slide index (`DuplicateSlideIndexError`).

### Version consistency and provenance

- `video.service.ts`'s `buildSlideTimingPlanForVideo(deckVersion,
  audioVersion, scriptVersion, audioDurationSeconds)` is the integration
  point that ties a **pinned** `SlideDeckVersion`, `AudioVersion`, and
  `ScriptVersion` together. It checks
  `deckVersion.scriptVersionId !== audioVersion.scriptVersionId` and
  throws `ScriptProvenanceMismatchError` if they disagree - this is the
  one script-provenance check the EXISTING data model actually supports
  (both fields are already directly-stored columns); no new field or
  migration was introduced to add a stronger guarantee.
- This function never fetches "the latest" deck/audio/script version on
  its own - it only operates on whatever specific version rows the
  caller passes in, so a pinned version is never silently substituted.
  Staleness checks (e.g. "is this AudioVersion still current for the
  lesson") remain the existing `runVideoGeneration` orchestration's job,
  unchanged by this task.
- Known limitation (not concealed): the current schema has no equivalent
  provenance link from a `SlideDeckVersion` back to the `ScriptVersion`
  it was rendered from in every historical case (slide decks predating
  that relationship, if any, would have no field to check), so this
  check is only as strong as the data already on the row - it is
  documented here as a limitation rather than papered over with an
  invented guarantee.

### Integration boundary for Task 15B.4

`buildSlideTimingPlanForVideo` and `computeSlideTimingPlan` are
deliberately **not called** from the existing `runVideoGeneration`
function - they are additive infrastructure only. Task 15B.4's FFmpeg
assembly step is expected to call `buildSlideTimingPlanForVideo` once per
render (after it has the pinned versions and Task 15B.2's rasterized PNG
paths) and consume the resulting `SlideTimingPlan` directly - ordered
`SlideTiming[]` entries line up 1:1 with `RasterizedSlide[]` by
`slideIndex`. There is intentionally only ONE timing algorithm in this
codebase; Task 15B.4 must not implement a second one in the worker.

### Tests

- `tests/probeAudioDuration.test.ts` - subprocess-mocked unit tests
  (valid/invalid/malformed ffprobe output, every error-mapping branch,
  stream-based probing, workspace cleanup). Mocks only `runProcess` via a
  hoisted `vi.mock(...)` factory wrapping `vi.importActual` - no
  `vi.resetModules()`/dynamic re-import of a statically-imported
  specifier anywhere, avoiding the Task 15B.2 module-identity bug.
- `tests/probeAudioDuration.integration.test.ts` - real-media: generates
  a small deterministic sine-tone fixture with real `ffmpeg`, then
  measures it with real `ffprobe` (no mocking). Self-reports BLOCKED
  (skipped, with a console warning) if `ffmpeg`/`ffprobe` are
  unavailable.
- `tests/slideTimingPlan.test.ts` - pure unit tests for the allocation
  algorithm and script-weighting function (equal/unequal weights, single
  and 12+ slide decks, minimum-duration enforcement and its infeasible-
  fallback case, every validation error, determinism, and the full set
  of script-mapping cases from the section above).

### Running this task's tests

```bash
# from apps/backend
npx vitest run tests/slideTimingPlan.test.ts tests/probeAudioDuration.test.ts tests/probeAudioDuration.integration.test.ts
```

The integration test file needs real `ffmpeg`/`ffprobe` on PATH (or
`FFMPEG_PATH`/`FFPROBE_PATH`) to exercise the real-media scenarios;
otherwise it reports BLOCKED rather than a false pass.

### What is, and is not, synchronized

The timing plan is **estimated slide pacing aligned to the real, measured
total audio duration** - every slide's start/end is anchored to that one
real number, and the plan's total always matches it exactly. It is
explicitly **not** word-level or sentence-level synchronization: there is
no speech-to-text, no forced alignment, and no per-word timestamp
anywhere in this codebase. A slide's allotted time reflects how much
narration TEXT maps to it relative to the rest of the script (or an equal
share, when no mapping exists) - not when its corresponding words are
actually spoken in the audio.

## Task 15B.4: real FFmpeg MP4 assembly

Produces a real, playable MP4 - H.264 video, AAC audio, 1920x1080,
30 FPS CFR, yuv420p, MP4 container with `+faststart` - from Task 15B.2's
ordered rasterized PNG slides, Task 15B.3's `SlideTimingPlan`, and an
existing narration audio file. This is new, additive infrastructure: it
does **not** call `buildSlideTimingPlanForVideo`, does not touch
`video.service.ts`, and is not wired into `runVideoGeneration` or any
worker. Task 15B.5 owns that integration.

### New files

- `src/lib/video/videoAssemblyErrors.ts` - error taxonomy. A base
  `VideoAssemblyError{code, diagnostics}` plus 24 named subclasses
  spanning input validation (`EmptySlideListError`,
  `DuplicateSlideIndexError`, `MissingSlideImageError`,
  `InvalidSlideImageDimensionsError`, `TimingPlanSlideMismatchError`,
  `ImpossibleFrameAllocationError`, `AudioDurationMismatchError`, ...),
  FFmpeg invocation (`MissingFfmpegError`, `FfmpegTimeoutError`,
  `FfmpegProcessFailedError`, `VideoAssemblyCancelledError`), and output
  probing (`OutputMissingError`, `MissingVideoStreamError`,
  `UnexpectedVideoCodecError`, `UnexpectedResolutionError`,
  `DurationDivergenceTooLargeError`, ...).
- `src/lib/video/frameAllocation.ts` - converts a `SlideTimingPlan`'s
  millisecond-precision boundaries onto the real 30 FPS frame grid (see
  "Frame-grid rounding policy" below).
- `src/lib/video/ffmpegConcat.ts` - builds and writes the FFmpeg concat
  demuxer input file from the ordered slides and their frame allocation,
  with correct path escaping.
- `src/lib/video/assembleMp4.ts` - orchestration: validates every input,
  materializes the audio source, builds the concat file, runs FFmpeg via
  the existing process runner, and returns the workspace-local output
  path plus the frame allocation used. Also exports
  `assembleAndValidateMp4`, which additionally runs `probeVideoOutput`
  on the result before returning.
- `src/lib/video/probeVideoOutput.ts` - independently re-inspects the
  assembled MP4 with real `ffprobe`, never trusting FFmpeg's own exit
  code or the file extension.

### FFmpeg input strategy

Uses the **concat demuxer** (`-f concat -safe 0 -i <list file>`) with
one `file`/`duration` line pair per slide, rather than per-image
`-loop 1 -t <duration> -i <png>` filter-graph chains. The concat demuxer
is the simplest approach that still gives explicit, per-slide, frame-
accurate control, and it avoids building an N-input filter graph (one
`concat` filter input per slide) that scales poorly and is harder to
verify. Per the FFmpeg wiki's documented "Slideshow" recipe, the final
listed image is repeated once more with **no** trailing `duration`
directive, because several FFmpeg versions do not reliably honor
`duration` on the last concat entry.

Concat-file paths are escaped per FFmpeg's own documented convention
(https://ffmpeg.org/ffmpeg-formats.html#concat): each path is wrapped in
single quotes, with any embedded single quote escaped as `'\''`. This is
unrelated to shell-injection concerns - these lines are parsed directly
by FFmpeg's own concat-format parser, never a shell - and is tested
against paths containing spaces, apostrophes, and Windows-style
backslashes.

FFmpeg is always invoked via the existing process runner
(`runProcess`, Task 15B.1) with an explicit argument array and
`shell: false`; no path or value is ever interpolated into a shell
command string.

### A real bug found and fixed by real-media testing: concat + CFR overshoot

Initial real end-to-end testing (concat file + `-r 30 -vsync cfr`, no
explicit total-duration cap) produced an assembled video measuring
**15.567s** against an intended **12.367s** - a 3.2s/96-frame overshoot,
caught immediately by `probeVideoOutput`'s own duration-divergence check.
Using `-vf showinfo` to inspect every decoded frame's PTS confirmed the
concat demuxer itself produced exactly correct per-frame timestamps
(ending exactly at 12.367s); the overshoot was isolated to the later
`-vsync cfr` resampling step, reproducible even with the encoder bypassed
entirely (`-f null -`), and still present (though smaller, +1.03s) even
without the "repeat last file" workaround. In other words: **concat-file
`duration` directives, even combined with the documented workaround, do
not by themselves guarantee frame-accurate total output duration** once
CFR resampling is applied on top.

A second candidate fix, `-frames:v <exact total frame count>`, was tried
next. It did produce frame-exact video (371 frames via a `-f null -` dry
run), but combined with real mapped audio in the full pipeline, it was
found to **also truncate the separately-mapped audio stream** - from a
real 580 AAC frames/12.345s down to 406 frames/8.64s. This is exactly the
audio-truncation failure mode the task explicitly warns against for
`-shortest`, reached instead through `-frames:v`'s own non-obvious
interaction with stream mapping. It was rejected for this reason.

**The fix actually used**: a global output option, `-t
<targetDurationSeconds>` (applied to the whole output/container, not to
one stream's encoder), where `targetDurationSeconds =
frameAllocation.totalFrames / fps`. This was empirically verified to
produce output video at exactly one frame over the target (372 vs. 371
frames, 33ms) - within the task's own explicitly allowed "within one
frame" tolerance - while leaving the mapped audio stream fully
untruncated at its true real duration. See the doc comment directly on
`buildFfmpegArgs` in `assembleMp4.ts` for the full before/after argument
list and the exact measured numbers; that comment documents a real,
non-obvious, hard-won fix and should not be removed or trivialized in a
future edit.

### Encoding settings

```
-c:v libx264 -preset medium -crf 20 -pix_fmt yuv420p
-r 30 -fps_mode cfr        # or -vsync cfr on FFmpeg builds that predate -fps_mode - see below
-t <targetDurationSeconds>
-c:a aac -b:a 192k -ar 48000 -ac 2
-movflags +faststart
-f mp4
```

- **`-fps_mode cfr` / `-vsync cfr` cross-version compatibility**
  (found via a real Windows 11 / FFmpeg 9.0.2 test run, not assumed):
  FFmpeg 9.x removed `-vsync` entirely (`Unrecognized option 'vsync'.`),
  while some Linux distributions still ship FFmpeg 4.4.2, which
  predates `-fps_mode` and does not recognize it either - there is no
  single flag that works unmodified on every FFmpeg version in use.
  `-fps_mode` is FFmpeg's own documented direct successor to `-vsync`
  (same purpose and accepted values, including `cfr`; see
  https://ffmpeg.org/ffmpeg.html#Advanced-options, where `-vsync` is
  documented as a deprecated alias for `-fps_mode`), so `assembleMp4`
  tries it FIRST on every call. If, and only if, FFmpeg's own stderr
  says `fps_mode` itself was the unrecognized option
  (`isFpsModeUnsupportedError` in `assembleMp4.ts`), it retries exactly
  once with the legacy `-vsync cfr` flag. Confirmed on FFmpeg 4.4.2: the rejected `-fps_mode` attempt fails in
  under 30ms, at argument-parsing time, before any real encoding work
  starts, so the fallback is never a wasted double-encode - only a
  cheap, one-time, per-call argument-parsing retry on an old FFmpeg
  build. Any other FFmpeg failure (a genuinely bad input, a real
  encoding error) is never retried, so a real problem is never masked
  or double-reported. Verified against a real FFmpeg 4.4.2 binary: the real invocation sequence is
  `-fps_mode` (rejected, exit 1) followed by `-vsync` (accepted, exit
  0), producing a fully valid, ffprobe-confirmed H.264/AAC output.
- **libx264, preset `medium`, CRF 20**: CRF 20 is visually
  near-lossless for slide/screen-recording-style content (large flat
  color regions, sharp text) while keeping encode time and output size
  reasonable; `medium` is libx264's own balanced default rather than
  trading quality for speed (`faster`) or size (`slower`) in either
  direction without a stated reason to.
- **yuv420p**: required for broad player/decoder compatibility.
- **AAC, 192kbps, 48kHz, stereo**: standard, broadly compatible
  narration-audio settings; 192kbps keeps spoken narration at a bitrate
  with no audible quality loss  at low encode cost.
- **`+faststart`**: moves the MP4 `moov` atom to the front of the file
  so playback (and Task 15B.5's later streaming/download path) can
  start before the whole file is downloaded.
- Source slide PNGs are already validated (Task 15B.2) to be exactly
  1920x1080; `assembleMp4` re-checks this itself and never
  upscales/downscales or crops them - no `scale` or `pad` filter is
  applied anywhere in this pipeline.
- Audio is mapped once, directly from the single real narration file
  (`-map 1:a:0`); no `-shortest`, no silence-padding, and no per-slide
  audio splitting/concatenation anywhere.

### Frame-grid rounding policy

`frameAllocation.ts`'s `computeFrameAllocation` converts a
`SlideTimingPlan`'s millisecond boundaries onto the 30 FPS integer frame
grid using **cumulative boundary rounding**, not independent per-slide
rounding:

```ts
frameEnd[i]      = round(cumulativeEndSeconds[i] * fps)
frameDuration[i] = frameEnd[i] - frameEnd[i - 1]
```

This guarantees the total frame count is always exactly
`round(totalSeconds * fps)` with zero cumulative drift, because each
slide's frame count is defined as the *difference* of two independently
rounded cumulative boundaries, not as its own independently-rounded
duration. Before allocating, `assertPlanInvariants` re-validates the
timing plan's own continuity guarantees (ascending order, no gaps,
starts at zero, positive durations) rather than trusting the caller.

If any slide would receive fewer than 1 frame at the target FPS (an
`ImpossibleFrameAllocationError`-feasible-to-detect case - e.g. a plan
with far more slides than frames available), the whole allocation is
**rejected explicitly** rather than silently dropping or merging that
slide.

### Audio synchronization policy

The real, measured audio file is the one and only authoritative source
for lesson duration (per Task 15B.3's own policy, re-enforced here).
`assembleMp4` re-probes the real audio duration via
`probeAudioDurationSeconds` and compares it against
`plan.audioDurationSeconds`, rejecting the whole assembly with
`AudioDurationMismatchError` if they disagree by more than a small
default tolerance (`audioDurationToleranceSeconds`, default 0.05s) -
this catches a stale or mismatched timing plan before any FFmpeg work
starts, rather than silently assembling an incorrect video.

Narration audio is never truncated, resampled in duration, split, or
padded with artificial silence anywhere in this pipeline. The `-t`
global output cap (above) bounds only the *video* stream's frame count
to the target; the audio track is mapped once, unmodified in duration,
from the real source file.

### Output validation (`probeVideoOutput.ts`)

After FFmpeg exits, the result is independently re-inspected with real
`ffprobe -v quiet -print_format json -show_format -show_streams`, never
trusting FFmpeg's own exit code or the `.mp4` file extension alone.
Checked, in order, with a specific typed error for each failure:

- output file exists and is non-empty
- JSON output parses (`MalformedProbeOutputError` otherwise)
- exactly one video stream, codec `h264`
- at least one audio stream, codec `aac`
- resolution exactly 1920x1080
- pixel format exactly `yuv420p`
- frame rate within `FRAME_RATE_TOLERANCE` (0.05) of 30
- video, audio, and container durations are present and plausible
- container duration within `durationToleranceSeconds` (default 0.5s -
  documented as accounting for AAC encoder priming/padding) of the
  expected (audio) duration
- video/audio duration divergence from each other is not excessive

An invalid MP4 is never persisted or handed back as a success:
`assembleAndValidateMp4` throws before returning if any of the above
checks fail.

### Resource management and limits

FFmpeg is run through the existing process runner (Task 15B.1), which
already provides bounded execution time, bounded stdout/stderr capture,
clear non-zero-exit handling, and process termination on timeout or
abort signal - `assembleMp4` maps `ProcessSpawnError` ->
`MissingFfmpegError`, `ProcessTimeoutError` -> `FfmpegTimeoutError`, and
`ProcessAbortedError` -> `VideoAssemblyCancelledError`. Default FFmpeg
timeout is 10 minutes (`DEFAULT_FFMPEG_TIMEOUT_MS`), overridable via
`AssembleMp4Options.ffmpegTimeoutMs`. The binary path honors the same
`FFMPEG_PATH`/`FFPROBE_PATH` environment-variable override convention as
`binaryCheck.ts`.

This task deliberately does **not** add worker-level concurrency limits
or a job queue around FFmpeg invocations - a single `assembleMp4` call
runs a single FFmpeg process to completion. Bounding how many renders
run concurrently across the whole system is explicitly Task 15B.5's
responsibility. Practically, a single CRF-20/preset-medium 1080p30
encode is CPU-bound (libx264) and holds modest, bounded memory; running
many of these concurrently on one machine without an external limit
would be the actual risk Task 15B.5 needs to manage.

### Storage integration

`assembleMp4` accepts the audio source as either a workspace-local file
path or a `Readable` stream (materialized into the workspace via the
existing storage-adapter streaming convention) - it never assumes a
particular storage backend owns the audio file. The assembled output is
written and kept **workspace-local only**; this task does not call
`StorageAdapter.putFile` itself. The returned `outputPath` is deliberately
shaped to be exactly what Task 15B.5 is expected to hand to
`StorageAdapter.putFile` once it decides the render should be persisted -
persistence, and any resulting DB/billing writes, are out of scope here.
All intermediate files (the concat list file, materialized audio, the
output MP4 itself) live inside the caller-supplied `VideoWorkspace` and
are cleaned up by `withTempWorkspace`'s own `finally` block on both
success and failure; `assembleMp4` never deletes a caller-owned source
artifact (an input slide PNG or the original audio file).

### Known limitations

- Not wired into any worker or `video.service.ts` orchestration yet -
  calling this from a real lesson render is Task 15B.5's job.
- No animations, transitions, subtitles, or music - per the task's own
  explicit instruction, none were added.
- The `durationToleranceSeconds` default (0.5s) is a deliberately
  generous allowance for AAC encoder priming/padding; a stricter
  tolerance could be adopted later if needed once Task 15B.5's real
  render volume is understood.

### Manual preview instructions

To regenerate a visual contact sheet of an assembled MP4 for manual
review (useful whenever this pipeline's visual output needs a quick
human check, without opening a video player):

```bash
ffmpeg -y -i <assembled.mp4> -vf "fps=1,scale=480:270,tile=4x4" -frames:v 1 <contact-sheet.png>
```

This samples one frame per second, scales each down, and tiles up to 16
of them into a single PNG grid - enough to visually confirm slide
ordering and approximate timing at a glance.

### Tests

- `tests/frameAllocation.test.ts` - pure unit tests (no mocking): single
  and many-slide allocations, awkward fractional-ms boundaries, the
  impossible-allocation rejection path, determinism, non-default FPS,
  invalid FPS, and six hand-crafted invariant-violation cases (gaps,
  overlaps, non-zero start, non-positive duration, non-ascending
  indices, zero slides).
- `tests/ffmpegConcat.test.ts` - pure unit tests: path escaping (plain,
  spaces, apostrophes, Windows backslashes), concat-file content
  construction and ordering, mismatched/out-of-order input rejection,
  and real file I/O round-trips for `writeConcatFile`.
- `tests/probeVideoOutput.test.ts` - subprocess-mocked unit tests
  (hoisted `vi.mock` + `vi.importActual`, no `vi.resetModules()`):
  frame-rate parsing, the full success path, and every individual
  failure-mapping branch from the validation checklist above.
- `tests/assembleMp4.test.ts` - subprocess-mocked unit tests: input
  validation (empty list, duplicate/missing/mismatched slide indices,
  wrong image dimensions, missing audio, audio-duration mismatch),
  FFmpeg invocation (exact documented argument list including `-t`,
  every process-runner error mapping), `buildFfmpegArgs` as a pure
  function, and workspace cleanup on both success and FFmpeg failure.
- `tests/assembleMp4.integration.test.ts` - real-media: generates a
  4-slide (visually distinct solid colors), unequal-and-fractional-
  duration fixture with a real synthetic narration track, in a fixture
  directory path deliberately containing a space and a filename
  containing an apostrophe. Assembles a real MP4, validates it with real
  `ffprobe` metadata checks, and - critically - decodes and pixel-
  samples a real frame at each slide boundary to confirm the expected
  slide color actually appears there, rather than relying on ffprobe
  metadata alone. Also includes a real-files mismatch-rejection case
  (a timing plan computed against a deliberately wrong audio duration).
  Self-reports BLOCKED (skipped, with a console warning) if
  `ffmpeg`/`ffprobe` are unavailable. **Important implementation note**:
  both the metadata and pixel-sampling assertions run *inside* the
  `withTempWorkspace` callback, not after it returns -
  `withTempWorkspace` deletes its temp directory, including the
  assembled output MP4 living inside it, unconditionally the instant the
  callback settles (see `tempWorkspace.ts`), so the output path is only
  guaranteed to exist while still inside that callback.

### Running this task's tests

```bash
# from apps/backend
npx vitest run tests/frameAllocation.test.ts tests/ffmpegConcat.test.ts tests/probeVideoOutput.test.ts tests/assembleMp4.test.ts tests/assembleMp4.integration.test.ts
```

The integration test file needs real `ffmpeg`/`ffprobe` on PATH (or
`FFMPEG_PATH`/`FFPROBE_PATH`) to exercise the real-media scenarios;
otherwise it reports BLOCKED rather than a false pass.

### Integration boundary for Task 15B.5

`assembleMp4`/`assembleAndValidateMp4` are deliberately **not called**
from any worker, service, or orchestration function in this task. Task
15B.5 is expected to: obtain Task 15B.2's rasterized slides and Task
15B.3's `SlideTimingPlan` for a pinned render, call
`assembleAndValidateMp4` inside a `withTempWorkspace` block, persist the
validated `outputPath` via `StorageAdapter.putFile` **before** that
block's callback returns (since the workspace - and the file at
`outputPath` - is deleted the instant the callback settles), and own all
concurrency/queueing/timeout-budget decisions across multiple simultaneous
renders.
