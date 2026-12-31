import type { Request, Response } from "express";
import { HttpError } from "../../middleware/errorHandler";
import { getPrimaryWorkspaceId } from "../identity/identity.service";
import {
  listAudioVersions,
  getAudioVersion,
  getCurrentAudioVersion,
  approveAudioVersion,
  getAudioDownload,
  getCurrentAudioDownload,
  getVoiceCapability,
  getVoicePreview,
  RangeNotSatisfiableError,
} from "./voice.service";
import { sendRangeableDownload, sendRangeNotSatisfiable } from "../../lib/http/rangeDownload";

function requireUserId(req: Request): string {
  if (!req.user) {
    throw new HttpError(401, "Not authenticated");
  }
  return req.user.id;
}

// Task 14: voice-domain operations only - generic generation routes
// (POST /api/generation/courses/:courseId/quotes and .../jobs with
// stage: "voice") are reused for quote/start/status/cancel, exactly like
// slides.controller.ts's own doc comment on this (no duplicate voice-
// specific job endpoints).

export async function capabilityHandler(_req: Request, res: Response) {
  // Deliberately no workspace/course/lesson scoping - the voice
  // capability surface (which provider is configured, its voices/
  // controls) is a server-wide configuration fact, not per-course data.
  // Still behind requireAuth (see voice.routes.ts) so it is never exposed
  // to an unauthenticated caller.
  const capability = await getVoiceCapability();
  res.json({ capability });
}

export async function list(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const { versions, approvedVersionId } = await listAudioVersions(
    workspaceId,
    req.params.courseId,
    req.params.lessonId,
  );
  res.json({ versions, approvedVersionId });
}

export async function get(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const version = await getAudioVersion(workspaceId, req.params.courseId, req.params.lessonId, req.params.versionId);
  res.json({ version });
}

export async function current(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const version = await getCurrentAudioVersion(workspaceId, req.params.courseId, req.params.lessonId);
  res.json({ version });
}

// No POST /generate route here - generating lesson audio goes through the
// existing generic generation-quote/generation-job endpoints (stage:
// "voice", stageInput: { lessonId, voiceId, voiceSettings?, instructions? }),
// exactly like slides. See voice.service.ts's buildVoiceInputSnapshot and
// generation.service.ts's estimateCreditsForStage/resolveProviderForStage.

export async function approveHandler(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const version = await approveAudioVersion(
    workspaceId,
    req.params.courseId,
    req.params.lessonId,
    req.params.versionId,
  );
  res.json({ version });
}

/**
 * TASK 15A (Video Generation Foundation), instruction 11: this module's
 * own `sendAudioDownload`/`sendRangeNotSatisfiable` (Task 14G's original
 * generated-audio seeking fix) were extracted into
 * lib/http/rangeDownload.ts as `sendRangeableDownload`/
 * `sendRangeNotSatisfiable`, since video downloads need byte-for-byte
 * the same header/status behavior and nothing about it is
 * audio-specific - see that module's own doc comment. `AudioDownload`
 * already has the exact same shape as that module's `RangeableDownload`,
 * so every existing call site below is unchanged in behavior - this is
 * purely a relocation, not a behavior change, and Task 14G's existing
 * Range/seeking tests exercise the exact same code, just relocated.
 */
const sendAudioDownload = sendRangeableDownload;

export async function downloadHandler(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  try {
    const download = await getAudioDownload(
      workspaceId,
      req.params.courseId,
      req.params.lessonId,
      req.params.versionId,
      req.headers.range,
    );
    sendAudioDownload(res, download);
  } catch (err) {
    if (err instanceof RangeNotSatisfiableError) {
      sendRangeNotSatisfiable(res, err);
      return;
    }
    throw err;
  }
}

export async function downloadCurrentHandler(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  try {
    const download = await getCurrentAudioDownload(workspaceId, req.params.courseId, req.params.lessonId, req.headers.range);
    sendAudioDownload(res, download);
  } catch (err) {
    if (err instanceof RangeNotSatisfiableError) {
      sendRangeNotSatisfiable(res, err);
      return;
    }
    throw err;
  }
}

/**
 * Task 14E (free voice preview). Deliberately NOT scoped to a
 * course/lesson - a voice belongs to the provider's catalog, not to any
 * one lesson (mirrors capabilityHandler's own reasoning above) - but
 * still behind requireAuth (see voice.routes.ts), and deliberately calls
 * ONLY voice.service.ts's getVoicePreview, never anything in the
 * generation/billing pipeline. For a provider-supplied reusable sample
 * (ElevenLabs), redirects the browser straight to it rather than
 * proxying bytes through this server - see getVoicePreview's own doc
 * comment and docs/voice-generation.md for why that's safe here. For a
 * provider that streams its own bytes (the mock provider's dedicated
 * audible preview fixture - see mockTtsProvider.ts's
 * AUDIBLE_PREVIEW_FIXTURE_BASE64; Task 14E.4 found the earlier shared-
 * with-`generate()` silent fixture played but produced no sound in a
 * real browser), streams them directly with whatever content type that
 * provider's preview actually is (set via `preview.mimeType` - never
 * hardcoded here, since it may differ from the download endpoint's
 * fixed audio/mpeg).
 */
export async function previewHandler(req: Request, res: Response) {
  requireUserId(req); // Preview still requires an authenticated session - see this handler's own doc comment.
  const preview = await getVoicePreview(req.params.voiceId);
  if (preview.kind === "redirect") {
    res.redirect(302, preview.url);
    return;
  }
  res.setHeader("Content-Type", preview.mimeType);
  res.setHeader("Cache-Control", "public, max-age=3600");
  res.send(preview.audio);
}
