import { createHash } from "node:crypto";
import type { Readable } from "node:stream";
import type {
  AudioVersion as PrismaAudioVersion,
  GenerationJob as PrismaGenerationJob,
  ScriptVersion as PrismaScriptVersion,
  Prisma,
} from "@prisma/client";
import { resolveEffectiveRichTextDoc, richDocToPlainText } from "@ai-course-builder/shared";
import type { AudioVersion, RichTextDoc, VoiceCapability, VoiceCatalogEntry } from "@ai-course-builder/shared";
import { prisma } from "../../lib/prisma";
import { env } from "../../config/env";
import { HttpError } from "../../middleware/errorHandler";
import { getOwnedCourse } from "../courses/courses.service";
import { storageAdapter } from "../../lib/storage";
import { GenerationValidationError } from "../../providers/ai/types";
import type { GenerationResult } from "../../providers/ai/types";
import { getTtsProvider, getTtsCapabilityProvider } from "../../providers/tts/registry";
import { TtsProviderError, TtsValidationError } from "../../providers/tts/types";
import type { TtsVoiceCatalogEntry } from "../../providers/tts/types";
import { ttsCharacterCountToCredits } from "../../providers/tts/pricing";
import { getTtsModelCapability } from "../../providers/tts/capabilities";
import {
  parseByteRange,
  RangeNotSatisfiableError,
} from "../../lib/http/rangeDownload";
// TASK 15A (Video Generation Foundation): video.service.ts's own targeted
// staleness function, called below from the exact point where an older
// approved AudioVersion is superseded - see that function's own doc
// comment. No cycle: video.service.ts never imports anything from this
// module.
import { staleVideosForAudioVersions } from "../video/video.service";
import { fencedApprove, moveLessonPointer, readLessonPointer, runCourseFirstApprovalTransaction } from "../lifecycle/approvalFence";
import { assertApprovalParentCurrent } from "../lifecycle/dependencyValidators";

type Tx = Prisma.TransactionClient;

interface ScriptContentForNarration {
  content?: string;
  sections?: { id?: string; heading?: string; content?: string }[];
  richText?: RichTextDoc | null;
}

/**
 * TASK 14 (Voice Generation) / Decision: "create ONE deterministic
 * normalization function responsible for deriving the exact text sent to
 * TTS... use the SAME normalization implementation for both generation
 * quote and generation execution."
 *
 * Deliberately NOT a new text-extraction implementation: ScriptVersion
 * already has an established, deterministic "what is this version's
 * actual narration text" resolver - `resolveEffectiveRichTextDoc` +
 * `richDocToPlainText` (see packages/shared/src/schemas/richText.ts),
 * which scripts.service.ts's own `editScriptVersion`/rich-text-editor
 * initialization already depends on for the identical "derive clean
 * narration-safe text, never headings, never markup" guarantee. Reusing it
 * here means Task 14 inherits an already-correct, already-tested
 * stripping of headings/Markdown/rich-text-document JSON for free, rather
 * than maintaining a second, parallel notion of "the text of a script."
 *
 * `richDocToPlainText` already joins non-heading blocks with a blank line
 * between them, which doubles as this function's own paragraph-boundary
 * signal for Decision 8's fallback chunking (see
 * narration chunking helper below) - no second boundary convention needed.
 */
export function normalizeNarrationText(scriptVersionRow: PrismaScriptVersion): string {
  const content = (scriptVersionRow.contentJson ?? {}) as ScriptContentForNarration;
  const effectiveDoc = resolveEffectiveRichTextDoc({
    richText: content.richText ?? null,
    sections: (content.sections ?? []).map((s) => ({ heading: s.heading ?? "", content: s.content ?? "" })),
    content: content.content ?? "",
  });
  return richDocToPlainText(effectiveDoc).trim();
}

/**
 * Decision 8 (chunking): the PRIMARY path is one TTS request per lesson.
 * This splits text ONLY when it exceeds `maxChars` - natural-boundary
 * first (paragraph, i.e. `richDocToPlainText`'s own "\n\n" join), falling
 * back to sentence boundaries only within a paragraph that is itself too
 * long, and finally a hard cut only if a single "sentence" alone exceeds
 * `maxChars` (never mid-sentence unless technically unavoidable, per the
 * task's explicit wording). Never splits on anything resembling a slide
 * boundary - there is no such concept at this layer (Decision 1).
 */
export function chunkNarrationText(text: string, maxChars: number): string[] {
  if (text.length <= maxChars) return [text];

  const paragraphs = text.split(/\n{2,}/).map((p) => p.trim()).filter((p) => p.length > 0);
  const chunks: string[] = [];
  let current = "";

  const flush = () => {
    if (current.trim().length > 0) chunks.push(current.trim());
    current = "";
  };

  const pushPiece = (piece: string) => {
    if (piece.length > maxChars) {
      // Still too long on its own - fall back to sentence boundaries.
      const sentences = piece.split(/(?<=[.!?])\s+/).filter((s) => s.length > 0);
      for (const sentence of sentences) {
        if (sentence.length > maxChars) {
          // A single "sentence" alone exceeds the limit - a hard cut is
          // technically unavoidable here (Decision 8's explicit carve-out).
          for (let i = 0; i < sentence.length; i += maxChars) {
            flush();
            chunks.push(sentence.slice(i, i + maxChars));
          }
          continue;
        }
        if ((current + " " + sentence).trim().length > maxChars) flush();
        current = current.length > 0 ? `${current} ${sentence}` : sentence;
      }
      return;
    }
    if ((current + "\n\n" + piece).trim().length > maxChars) flush();
    current = current.length > 0 ? `${current}\n\n${piece}` : piece;
  };

  for (const paragraph of paragraphs) pushPiece(paragraph);
  flush();
  return chunks;
}

// Task 14F.1: MAX_TTS_REQUEST_CHARS (a hardcoded, provider-wide 4,500)
// has been removed. It was never a real ElevenLabs limit - it was a
// Task 14C placeholder, picked only because multi-chunk MP3
// concatenation couldn't be verified safe (see this file's own doc
// comment further down, in runVoiceGeneration, for that still-current
// history/decision). The real, model-specific request-size ceiling now
// comes from providers/tts/capabilities.ts's getTtsModelCapability,
// looked up per-job (see runVoiceGeneration below) rather than as a
// single constant here.

/**
 * Resolves the owning course and the Lesson, confirming the lesson belongs
 * to the course (404, not 403) - the same duplicated-per-stage-module
 * convention scripts.service.ts/slides.service.ts each already follow
 * independently (see slides.service.ts's own doc comment on this exact
 * pattern).
 */
async function getOwnedLesson(workspaceId: string, courseId: string, lessonId: string) {
  await getOwnedCourse(workspaceId, courseId);
  const lesson = await prisma.lesson.findUnique({ where: { id: lessonId } });
  if (!lesson || lesson.courseId !== courseId) {
    throw new HttpError(404, "Lesson not found");
  }
  return lesson;
}

async function getCurrentAudioVersionRow(lessonId: string): Promise<PrismaAudioVersion | null> {
  return prisma.audioVersion.findFirst({ where: { lessonId }, orderBy: { version: "desc" } });
}

function toWireAudioVersion(row: PrismaAudioVersion): AudioVersion {
  return {
    id: row.id,
    lessonId: row.lessonId,
    courseId: row.courseId,
    scriptVersionId: row.scriptVersionId,
    generationJobId: row.generationJobId,
    version: row.version,
    voiceId: row.voiceId,
    voiceSettings: (row.voiceSettingsJson as Record<string, unknown> | null) ?? null,
    instructions: row.instructions,
    status: row.status.toLowerCase() as AudioVersion["status"],
    audioFile: row.audioArtifactId
      ? {
          artifactId: row.audioArtifactId,
          mimeType: row.audioMimeType ?? "audio/mpeg",
          size: row.audioFileSize ?? null,
          durationSeconds: row.durationSeconds ?? null,
          generatedAt: (row.audioGeneratedAt ?? row.updatedAt).toISOString(),
        }
      : null,
    approvedAt: row.approvedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * Decision 1's generation gate, mirroring slides.service.ts's
 * `isSlideGenerationReady` exactly one stage further down the pipeline:
 * ready only if the lesson has an explicit approved-script pointer AND
 * that version's own status is still live (APPROVED or WAIVED). Audio
 * depends on the lesson's APPROVED script, never merely "current" -
 * same reasoning as slides.
 */
export async function isVoiceGenerationReady(lessonId: string): Promise<boolean> {
  const lesson = await prisma.lesson.findUnique({
    where: { id: lessonId },
    include: { approvedScriptVersion: true },
  });
  if (!lesson?.approvedScriptVersionId || !lesson.approvedScriptVersion) return false;
  return lesson.approvedScriptVersion.status === "APPROVED" || lesson.approvedScriptVersion.status === "WAIVED";
}

/**
 * Task 14's analogue of slides.service.ts's `buildSlideDeckInputSnapshot`:
 * resolves the generation gate and every piece of authoritative context a
 * voice-generation job should be built from, exactly once, at
 * quote-creation time. The client supplies only `lessonId`, `voiceId`,
 * optional `voiceSettings`/`instructions`; the lesson's approved
 * ScriptVersion is resolved here, server-side (Decision 1 - never trusted
 * from the client, never merely "the latest" script).
 *
 * `characterCount` is computed here (quote time) from the SAME
 * `normalizeNarrationText` the worker calls again at execution time
 * (Decision 4's EXECUTION step: "rebuild/validate exact narration input
 * from the expected ScriptVersion, measure exact text actually sent") -
 * deterministic and therefore comparable, without needing to carry the
 * (potentially large) narration text itself through costDriversJson/
 * inputSnapshot.
 */
export async function buildVoiceInputSnapshot(
  courseId: string,
  stageInput: { lessonId?: string; voiceId?: string; voiceSettings?: Record<string, unknown>; instructions?: string } | undefined,
): Promise<Record<string, unknown>> {
  const lessonId = stageInput?.lessonId;
  const voiceId = stageInput?.voiceId;
  if (!lessonId) {
    throw new HttpError(400, "lessonId is required to generate voice audio");
  }
  if (!voiceId) {
    throw new HttpError(400, "voiceId is required to generate voice audio");
  }

  const lesson = await prisma.lesson.findUnique({ where: { id: lessonId } });
  if (!lesson || lesson.courseId !== courseId) {
    throw new HttpError(404, "Lesson not found");
  }

  const ready = await isVoiceGenerationReady(lessonId);
  if (!ready) {
    throw new HttpError(
      400,
      "This lesson does not have an approved (or waived) script yet; approve or waive a script version before generating audio",
    );
  }

  const scriptVersionId = lesson.approvedScriptVersionId as string;
  const scriptVersion = await prisma.scriptVersion.findUnique({ where: { id: scriptVersionId } });
  if (!scriptVersion) {
    // Defensive - isVoiceGenerationReady() already implies this exists.
    throw new HttpError(400, "This lesson's approved script version could not be found");
  }

  const normalizedText = normalizeNarrationText(scriptVersion);
  if (normalizedText.length === 0) {
    throw new HttpError(400, "This script has no narration text to speak once normalized");
  }

  return {
    lessonId,
    scriptVersionId,
    voiceId,
    voiceSettings: stageInput?.voiceSettings ?? null,
    instructions: stageInput?.instructions ?? null,
    characterCount: normalizedText.length,
  };
}

export async function listAudioVersions(
  workspaceId: string,
  courseId: string,
  lessonId: string,
): Promise<{ versions: AudioVersion[]; approvedVersionId: string | null }> {
  const lesson = await getOwnedLesson(workspaceId, courseId, lessonId);
  const versions = await prisma.audioVersion.findMany({ where: { lessonId }, orderBy: { version: "desc" } });
  return { versions: versions.map(toWireAudioVersion), approvedVersionId: lesson.approvedAudioVersionId };
}

export async function getAudioVersion(
  workspaceId: string,
  courseId: string,
  lessonId: string,
  versionId: string,
): Promise<AudioVersion> {
  await getOwnedLesson(workspaceId, courseId, lessonId);
  const version = await prisma.audioVersion.findUnique({ where: { id: versionId } });
  if (!version || version.lessonId !== lessonId) {
    throw new HttpError(404, "Audio version not found");
  }
  return toWireAudioVersion(version);
}

export async function getCurrentAudioVersion(
  workspaceId: string,
  courseId: string,
  lessonId: string,
): Promise<AudioVersion | null> {
  await getOwnedLesson(workspaceId, courseId, lessonId);
  const current = await getCurrentAudioVersionRow(lessonId);
  return current ? toWireAudioVersion(current) : null;
}

/**
 * Decision 6: approval is OPTIONAL, never a generation-readiness gate for
 * anything downstream - but it is still tracked the same single-explicit-
 * pointer way every other stage's approval already is. Mirrors
 * scripts.service.ts's/slides.service.ts's approveScriptVersion/
 * approveSlideDeckVersion exactly.
 */
export async function approveAudioVersion(
  workspaceId: string,
  courseId: string,
  lessonId: string,
  versionId: string,
): Promise<AudioVersion> {
  await getOwnedLesson(workspaceId, courseId, lessonId);
  const version = await prisma.audioVersion.findUnique({ where: { id: versionId } });
  if (!version || version.lessonId !== lessonId) {
    throw new HttpError(404, "Audio version not found");
  }
  if (version.status === "STALE") {
    throw new HttpError(409, "This audio version is stale and cannot be approved");
  }

  // A.4B.2-Fix1 (F11/F12): status fence, in-transaction pointer read, VIDEO invalidation of the superseded audio BEFORE the Lesson pointer (Audio -> Video -> Lesson),
  // then a Lesson compare-and-set. TASK 15A instruction 10 semantics are unchanged: only a video pinned to exactly the superseded audio id is staled.
  // B5.3 (F41 approval side, D17): Course lock FIRST, then the parent script is validated, then the unchanged fence / cascade / pointer protocol.
  const updated = await runCourseFirstApprovalTransaction(prisma, { workspaceId, courseId }, async (tx) => {
    await assertApprovalParentCurrent(tx, "audio", { id: versionId, lessonId, courseId });
    await fencedApprove(tx, "audio", { id: versionId, lessonId, courseId });
    const previousApprovedAudioVersionId = await readLessonPointer(tx, lessonId, "approvedAudioVersionId");
    if (previousApprovedAudioVersionId && previousApprovedAudioVersionId !== versionId) {
      await staleVideosForAudioVersions(tx, courseId, [previousApprovedAudioVersionId]);
    }
    await moveLessonPointer(tx, lessonId, "approvedAudioVersionId", previousApprovedAudioVersionId, versionId);
    const approved = await tx.audioVersion.findUnique({ where: { id: versionId } });
    if (!approved) throw new HttpError(404, "Audio version not found");
    return approved;
  });
  return toWireAudioVersion(updated);
}

export interface AudioDownload {
  stream: Readable;
  mimeType: string;
  fileName: string;
  size: number | null;
  /**
   * Task 14G (generated-audio seeking): the inclusive byte span actually
   * returned in `stream`, set ONLY when this is a partial-content
   * response (the caller should send HTTP 206 + Content-Range). `null`
   * means `stream` is the full object (HTTP 200) - either because no
   * Range header was sent, or because it was malformed/unsupported and
   * was safely ignored (see `parseByteRange`'s own doc comment).
   */
  range: { start: number; end: number } | null;
}

/**
 * TASK 15A (Video Generation Foundation), instruction 11: `parseByteRange`
 * and `RangeNotSatisfiableError` moved to lib/http/rangeDownload.ts, since
 * video downloads need the identical byte-range parsing/error behavior
 * and the logic itself has nothing audio-specific about it - see that
 * module's own doc comment. Re-exported here (rather than updating every
 * import site) so voice.controller.ts's existing
 * `import { RangeNotSatisfiableError } from "./voice.service"` keeps
 * working completely unchanged, and Task 14G's existing Range/seeking
 * tests keep exercising the exact same code, just relocated.
 */
export { parseByteRange, RangeNotSatisfiableError };

function audioDownloadFileName(lessonTitle: string, version: number): string {
  const safe = lessonTitle.replace(/[^a-zA-Z0-9-_ ]/g, "").trim().replace(/\s+/g, "-").slice(0, 80) || "narration";
  return `${safe}-v${version}.mp3`;
}

async function toAudioDownload(row: PrismaAudioVersion, rangeHeader?: string): Promise<AudioDownload> {
  if (!row.audioArtifactId) {
    throw new HttpError(404, "This audio version has not been generated yet");
  }
  const artifact = await prisma.artifact.findUnique({ where: { id: row.audioArtifactId } });
  if (!artifact) {
    throw new HttpError(404, "The generated audio file could not be found");
  }
  const lesson = await prisma.lesson.findUnique({ where: { id: row.lessonId } });
  const totalSize = artifact.size ?? null;
  // Task 14G: range is resolved BEFORE opening any stream (may throw
  // RangeNotSatisfiableError), and only attempted at all when the total
  // size is actually known - a null size (never actually possible for a
  // successfully generated AudioVersion, but not provably impossible at
  // the type level) safely falls back to serving the full object, since
  // there is nothing to validate a range against.
  const range = totalSize != null ? parseByteRange(rangeHeader, totalSize) : null;
  const stream = range
    ? await storageAdapter.getRange(artifact.storageKey, range.start, range.end)
    : await storageAdapter.get(artifact.storageKey);
  return {
    stream,
    mimeType: artifact.mimeType ?? "audio/mpeg",
    fileName: audioDownloadFileName(lesson?.title ?? "narration", row.version),
    size: totalSize,
    range,
  };
}

export async function getAudioDownload(
  workspaceId: string,
  courseId: string,
  lessonId: string,
  versionId: string,
  rangeHeader?: string,
): Promise<AudioDownload> {
  await getOwnedLesson(workspaceId, courseId, lessonId);
  const version = await prisma.audioVersion.findUnique({ where: { id: versionId } });
  if (!version || version.lessonId !== lessonId) {
    throw new HttpError(404, "Audio version not found");
  }
  return toAudioDownload(version, rangeHeader);
}

export async function getCurrentAudioDownload(
  workspaceId: string,
  courseId: string,
  lessonId: string,
  rangeHeader?: string,
): Promise<AudioDownload> {
  await getOwnedLesson(workspaceId, courseId, lessonId);
  const current = await getCurrentAudioVersionRow(lessonId);
  if (!current) {
    throw new HttpError(404, "This lesson has no generated audio yet");
  }
  return toAudioDownload(current, rangeHeader);
}

/**
 * Task 14's analogue of slides.service.ts's `staleSlideDecksForScriptVersions`
 * one stage further down the pipeline - stales any live (IN_REVIEW/
 * APPROVED/WAIVED) AudioVersion built from one of the given ScriptVersions.
 * Called ONLY from scripts.service.ts's `approveScriptVersion`, at the
 * exact same call site as the existing `staleSlideDecksForScriptVersions`
 * call (a *different* ScriptVersion superseding the one audio was built
 * from) - never from a slide-only change, since audio depends on its
 * source ScriptVersion, not SlideDeckVersion (the task's explicit "do not
 * stale audio merely because slides changed" requirement is satisfied for
 * free simply by this function never being called from anywhere slide-only
 * changes flow through).
 */
// A.4B.2: the implementation (now also propagating to dependent videos) lives in lifecycle/downstreamStaleness.ts.
export { staleAudioVersionsForScriptVersions } from "../lifecycle/downstreamStaleness";

/**
 * Decision 4 / Task 14A.1 §9: the frontend's provider-neutral capability
 * surface - which voices and which structured controls the CURRENTLY
 * CONFIGURED TTS provider actually supports, resolved server-side so the
 * frontend never hardcodes ElevenLabs-specific controls as universal TTS
 * concepts. Mirrors the mock-mode-needs-no-credentials posture everywhere
 * else: the mock provider happily returns its own small catalog and an
 * empty controls list.
 */
/**
 * Task 14E: maps a provider's internal TtsVoiceCatalogEntry (which also
 * carries the provider's raw previewUrl, used only by getVoicePreview
 * below) onto the wire-level VoiceCatalogEntry (packages/shared), which
 * never exposes a raw provider URL - see that schema's own doc comment on
 * why `previewAvailable` is a boolean, not a URL.
 */
function toWireVoiceCatalogEntry(entry: TtsVoiceCatalogEntry): VoiceCatalogEntry {
  return {
    voiceId: entry.voiceId,
    name: entry.name,
    gender: entry.gender,
    description: entry.description,
    category: entry.category,
    accent: entry.accent,
    language: entry.language,
    previewAvailable: entry.previewUrl != null,
  };
}

export async function getVoiceCapability(): Promise<VoiceCapability> {
  const providerName = env.TTS_PROVIDER;
  const capability = getTtsCapabilityProvider(providerName);
  const voices = capability ? await capability.listVoices() : [];
  const controls = capability ? capability.listControls() : [];
  return { provider: providerName, voices: voices.map(toWireVoiceCatalogEntry), controls, outputFormat: "mp3" };
}

export interface VoicePreviewStream {
  kind: "redirect";
  url: string;
}
export interface VoicePreviewAudio {
  kind: "stream";
  audio: Buffer;
  mimeType: string;
}
export type VoicePreviewResult = VoicePreviewStream | VoicePreviewAudio;

/**
 * Task 14E (free voice preview): resolves how to serve a preview for one
 * voice, from the CURRENTLY CONFIGURED provider only (never a provider
 * the voiceId happens to look like it belongs to - this is never asked to
 * guess across providers). Deliberately calls ONLY
 * `TtsCapabilityProvider.getVoicePreview` - never `TtsProvider.generate` -
 * so a preview can never create billable usage, a GenerationQuote/Job, an
 * AudioVersion, or an Artifact; see voice.controller.ts's previewHandler,
 * which is the only caller, and docs/voice-generation.md's "Billing
 * boundary" section for the full decision record.
 */
export async function getVoicePreview(voiceId: string): Promise<VoicePreviewResult> {
  const providerName = env.TTS_PROVIDER;
  const capability = getTtsCapabilityProvider(providerName);
  if (!capability) {
    throw new HttpError(404, "This voice provider does not support previews.");
  }
  const preview = await capability.getVoicePreview(voiceId);
  if (preview.kind === "unavailable") {
    throw new HttpError(404, "No preview is available for this voice.");
  }
  return preview;
}

/**
 * Decision 5 (storage ordering): unlike slides' PPTX rendering (a separate,
 * deterministic, non-AI, already-decoupled action - see
 * slides.service.ts's `renderSlideDeckVersionRow`), for Voice the billed
 * TTS provider call and the durable storage write of its output are THE
 * SAME STEP, with no decoupling point available. This function is
 * therefore called directly from generation.worker.ts's `runClaimedJob`
 * INSTEAD OF `provider.generate(...)` for a "voice" stage job - never as a
 * `stageSuccessHandlers` entry (those run inside the DB success
 * transaction, which per Decision 5 must never contain network/storage
 * I/O) - and it performs the TTS call AND the storage write itself,
 * returning a `GenerationResult`-shaped value (so the rest of the worker's
 * transactional completion logic - reconciliation, the SUCCEEDED
 * transition, `handleVoiceSuccess` below - stays completely generic)
 * together with the `storageKey` it already wrote, so the worker's catch
 * block can best-effort clean up an orphaned file if the DB transaction
 * that follows fails.
 *
 * Decision 4 EXECUTION step: rebuilds/validates the exact narration input
 * from the expected ScriptVersion (never trusting a possibly-stale snapshot
 * string), using the SAME `normalizeNarrationText` the quote step used, and
 * measures the exact text actually sent - the provider's own reported
 * `characterCount` is what's persisted as actual usage (see
 * `TtsGenerateResult`'s own doc comment on why that, not a locally
 * recomputed count, is authoritative).
 */
export async function runVoiceGeneration(
  job: PrismaGenerationJob,
): Promise<{ result: GenerationResult; storageKey: string }> {
  const snapshot =
    (job.inputSnapshot as
      | {
          stageInput?: {
            lessonId?: string;
            scriptVersionId?: string;
            voiceId?: string;
            voiceSettings?: Record<string, string | number | boolean> | null;
            instructions?: string | null;
          };
        }
      | null
    )?.stageInput ?? {};
  const scriptVersionId = snapshot.scriptVersionId;
  const voiceId = snapshot.voiceId;
  if (!scriptVersionId || !voiceId) {
    throw new GenerationValidationError("voice job is missing scriptVersionId/voiceId in its input snapshot");
  }

  const scriptVersion = await prisma.scriptVersion.findUnique({ where: { id: scriptVersionId } });
  if (!scriptVersion) {
    throw new GenerationValidationError("voice job's source script version no longer exists");
  }

  const normalizedText = normalizeNarrationText(scriptVersion);
  if (normalizedText.length === 0) {
    throw new GenerationValidationError("This script has no narration text to speak once normalized");
  }

  const provider = getTtsProvider(job.provider ?? "mock");

  // Task 14F.1: the request-size limit is resolved from the (provider,
  // model) PINNED TO THIS JOB (job.provider/job.model, written at
  // job-creation time - see generation.service.ts's createGenerationJob
  // and resolveProviderForStage), never from the current
  // env.ELEVENLABS_MODEL_ID. This mirrors exactly how voiceId itself is
  // already pinned via the quote's costDriversJson (Task 14E, Section
  // G) - a job must behave the same way it did when it was quoted/
  // created, even if ELEVENLABS_MODEL_ID is changed afterward. Using the
  // job's own provider/model also means a capability lookup failure
  // here is deterministic and reproducible, not dependent on whatever
  // happens to be configured in the environment at execution time.
  const modelCapability = getTtsModelCapability(job.provider ?? "mock", job.model ?? "mock");
  const chunks = chunkNarrationText(normalizedText, modelCapability.safeMaxCharactersPerRequest);

  // Task 14C review finding: Decision 8's fallback chunking path
  // (splitting narration into multiple TTS requests, then
  // Buffer.concat-ing each chunk's independently-encoded MP3 response) was
  // never actually exercised or verified end-to-end - every existing test
  // only covers the pure text-splitting helper (chunkNarrationText), never
  // runVoiceGeneration with more than one chunk. A LAME-style MP3 encoder
  // (which is what MockTtsProvider's own fixture was produced with, and
  // very likely what ElevenLabs uses internally too, though this is
  // unverified without a live call) embeds its own ID3v2 tag and
  // Xing/LAME info frame at the START of every independent encode. Naively
  // concatenating N such buffers embeds N-1 extra header blocks MID-STREAM
  // in the result, which measureMp3DurationSeconds's constant-bitrate,
  // size-based formula cannot distinguish from real audio data (it only
  // locates the FIRST frame sync, then treats every remaining byte as
  // audio) - silently inflating the reported duration, and more generally
  // producing a file that is not a clean, well-formed MP3 even if many
  // players would still tolerate it. This cannot be proven safe without a
  // real ElevenLabs response to inspect, which the original build environment cannot make
  // (no live network access, and live calls are not authorized here
  // regardless). Per this review's own explicit instruction ("if the
  // fallback cannot be proven safe, prefer explicitly rejecting oversized
  // scripts for this MVP over shipping corrupt audio"), reject rather than
  // attempt concatenation - chunkNarrationText itself stays in place
  // (independently tested, and still useful to compute this check), only
  // the multi-chunk TTS-request/concatenation path is disabled.
  if (chunks.length > 1) {
    // Task 14F.1: this message is now model-aware - it cites the real
    // (provider, model) pinned to this job, that model's actual
    // application-safe limit, AND its underlying provider-documented
    // limit, rather than the old message's misleading flat "4500"
    // figure (which was never a real ElevenLabs limit - see
    // capabilities.ts's own doc comment). The decision to reject rather
    // than chunk-and-concatenate is UNCHANGED from Task 14C/14F's audit
    // - only the threshold and the wording are fixed.
    throw new GenerationValidationError(
      `This lesson's narration is too long for a single text-to-speech request using ${modelCapability.modelId} ` +
        `(${normalizedText.length} characters, application safe limit ${modelCapability.safeMaxCharactersPerRequest}; ` +
        `provider documented limit ${modelCapability.providerMaxCharactersPerRequest}). Multi-request audio assembly ` +
        "is not currently enabled, so generation was rejected rather than risk producing invalid audio. Shorten " +
        "this lesson's script, or split it into multiple lessons, before generating audio.",
    );
  }

  const audioBuffers: Buffer[] = [];
  let totalCharacterCount = 0;
  let lastExternalRef: string | undefined;
  let providerMetadata: Record<string, unknown> | undefined;
  let mimeType = "audio/mpeg";

  try {
    for (const chunk of chunks) {
      const chunkResult = await provider.generate({
        text: chunk,
        voiceId,
        voiceSettings: snapshot.voiceSettings ?? undefined,
        outputFormat: "mp3",
      });
      audioBuffers.push(chunkResult.audio);
      totalCharacterCount += chunkResult.characterCount;
      lastExternalRef = chunkResult.externalRef;
      providerMetadata = chunkResult.providerMetadata;
      mimeType = chunkResult.mimeType;
    }
  } catch (err) {
    if (err instanceof TtsValidationError) {
      throw new GenerationValidationError(err.message);
    }
    if (err instanceof TtsProviderError) {
      throw new Error(`TTS provider failure: ${err.message}`);
    }
    throw err;
  }

  // Decision 8: chunk retry/usage accounting must be safe if fallback
  // chunking occurs - each chunk's own reported characterCount is summed,
  // never re-derived from the whole text, so a partial-chunk retry (should
  // one ever be added later) can never silently double- or under-count.
  const audio = chunks.length === 1 ? audioBuffers[0] : Buffer.concat(audioBuffers);
  if (audio.length === 0) {
    throw new Error("TTS provider returned empty audio");
  }

  // Task 14C review fix: compute the (pure, side-effect-free) pricing
  // lookup BEFORE the storage write below, not after. ttsCharacterCountToCredits
  // can throw (UnknownTtsModelPricingError) if job.provider/job.model isn't
  // in TTS_PRICING_TABLE, and it depends only on totalCharacterCount/
  // provider/model - never on the audio bytes - so there is no reason for
  // it to run after storageAdapter.put. Running it after would mean a
  // pricing-lookup failure could throw AFTER a file was already durably
  // written, but BEFORE this function returns `storageKey` to
  // generation.worker.ts's runClaimedJob - which can only clean up a
  // storage orphan it actually knows about (storedAudioKey is only set
  // from this function's return value). Computing it first means any
  // pricing failure happens before anything is written to storage at all,
  // so there is nothing to orphan.
  const actualCreditsUsed = ttsCharacterCountToCredits(
    job.provider ?? "mock",
    job.model ?? "mock",
    totalCharacterCount,
  );

  const durationSeconds = measureMp3DurationSeconds(audio);
  const checksum = createHash("sha256").update(audio).digest("hex");
  const storageKey = await storageAdapter.put(audio, "narration.mp3");

  const result: GenerationResult = {
    output: {
      storageKey,
      mimeType,
      size: audio.length,
      checksum,
      durationSeconds,
      characterCount: totalCharacterCount,
      chunkCount: chunks.length,
    },
    actualCreditsUsed,
    usageMetadata: {
      provider: job.provider ?? "mock",
      model: job.model ?? "mock",
      characterCount: totalCharacterCount,
      chunkCount: chunks.length,
      externalRef: lastExternalRef,
      ...(providerMetadata ? { providerMetadata } : {}),
    },
  };

  return { result, storageKey };
}

/**
 * Worker stage-success handler for "voice" (see
 * generation.stageHandlers.ts's `stageSuccessHandlers`). Runs INSIDE the
 * same success transaction `runClaimedJob` already wraps reconciliation
 * and the SUCCEEDED transition in - by this point `runVoiceGeneration`
 * above has ALREADY durably written the audio file to storage (Decision
 * 5), so this function does no I/O beyond the DB writes: it creates the
 * Artifact row pointing at that already-written storageKey and the new
 * AudioVersion row referencing it, exactly the ordering Decision 5
 * requires (storage write -> DB success transaction -> Artifact/
 * AudioVersion persistence).
 */
export async function handleVoiceSuccess(
  tx: Tx,
  job: PrismaGenerationJob,
  result: GenerationResult,
): Promise<{ targetType: string; targetId: string }> {
  const snapshot =
    (job.inputSnapshot as
      | {
          stageInput?: {
            lessonId?: string;
            scriptVersionId?: string;
            voiceId?: string;
            voiceSettings?: Record<string, unknown> | null;
            instructions?: string | null;
          };
        }
      | null
    )?.stageInput ?? {};
  const lessonId = snapshot.lessonId;
  const scriptVersionId = snapshot.scriptVersionId;
  if (!lessonId || !scriptVersionId) {
    throw new Error("voice job is missing lessonId/scriptVersionId in its input snapshot");
  }

  const output = result.output as {
    storageKey?: string;
    mimeType?: string;
    size?: number;
    checksum?: string;
    durationSeconds?: number | null;
  };
  if (!output.storageKey || typeof output.size !== "number" || !output.checksum) {
    // Defensive only - runVoiceGeneration (the only producer of a "voice"
    // GenerationResult) always sets all three together; this guards
    // against a future caller shape mismatch rather than a real runtime
    // path.
    throw new Error("voice job result is missing required storage metadata (storageKey/size/checksum)");
  }

  const course = await tx.course.findUnique({ where: { id: job.courseId } });
  if (!course) {
    throw new Error("voice job's course no longer exists");
  }

  const previous = await tx.audioVersion.findFirst({ where: { lessonId }, orderBy: { version: "desc" } });
  const nextVersion = (previous?.version ?? 0) + 1;

  const artifact = await tx.artifact.create({
    data: {
      workspaceId: course.workspaceId,
      type: "lesson_audio_mp3",
      storageKey: output.storageKey,
      size: output.size,
      mimeType: output.mimeType ?? "audio/mpeg",
      checksum: output.checksum,
      status: "active",
    },
  });

  const created = await tx.audioVersion.create({
    data: {
      lessonId,
      courseId: job.courseId,
      scriptVersionId,
      generationJobId: job.id,
      version: nextVersion,
      voiceId: snapshot.voiceId ?? null,
      voiceSettingsJson: (snapshot.voiceSettings as Prisma.InputJsonValue | null) ?? undefined,
      instructions: snapshot.instructions ?? null,
      durationSeconds: output.durationSeconds ?? null,
      audioArtifactId: artifact.id,
      audioMimeType: output.mimeType ?? "audio/mpeg",
      audioFileSize: output.size ?? null,
      audioGeneratedAt: new Date(),
      status: "IN_REVIEW",
    },
  });

  return { targetType: "AudioVersion", targetId: created.id };
}

/**
 * Deterministic, honest duration measurement from the ACTUAL returned MP3
 * bytes (never a words-per-minute guess - this model's own schema comment
 * on `durationSeconds` explicitly requires "measured from the actual TTS
 * provider response, never AI-authoritative duration guessing"). Parses
 * past an optional leading ID3v2 tag, reads the first MPEG audio frame
 * header to recover its bitrate, and assumes constant bitrate for the rest
 * of the stream - true for ElevenLabs' `mp3_44100_128`-style fixed-bitrate
 * output formats (Decision 7), which is the only MP3 output format this
 * provider ever requests. Returns null (never a fabricated number) if no
 * valid MPEG frame sync can be found, e.g. a non-MP3 or corrupt buffer.
 */
export function measureMp3DurationSeconds(buffer: Buffer): number | null {
  const BITRATES_V1_L3 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
  const SAMPLE_RATES_V1 = [44100, 48000, 32000];

  let offset = 0;
  if (buffer.length > 10 && buffer.toString("latin1", 0, 3) === "ID3") {
    const size =
      ((buffer[6] & 0x7f) << 21) | ((buffer[7] & 0x7f) << 14) | ((buffer[8] & 0x7f) << 7) | (buffer[9] & 0x7f);
    offset = 10 + size;
  }

  for (let i = offset; i < buffer.length - 4; i++) {
    if (buffer[i] !== 0xff || (buffer[i + 1] & 0xe0) !== 0xe0) continue;
    const versionBits = (buffer[i + 1] >> 3) & 0x03; // 3 = MPEG1
    const layerBits = (buffer[i + 1] >> 1) & 0x03; // 1 = Layer III
    if (versionBits !== 3 || layerBits !== 1) continue;
    const bitrateIndex = (buffer[i + 2] >> 4) & 0x0f;
    const sampleRateIndex = (buffer[i + 2] >> 2) & 0x03;
    const bitrateKbps = BITRATES_V1_L3[bitrateIndex];
    const sampleRate = SAMPLE_RATES_V1[sampleRateIndex];
    if (!bitrateKbps || !sampleRate) continue;

    const audioDataBytes = buffer.length - i;
    const durationSeconds = (audioDataBytes * 8) / (bitrateKbps * 1000);
    return Math.round(durationSeconds);
  }
  return null;
}
