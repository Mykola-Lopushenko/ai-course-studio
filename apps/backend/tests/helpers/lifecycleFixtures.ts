/* eslint-disable @typescript-eslint/no-explicit-any */
import { db } from "./fake-prisma";

export type Status = "IN_REVIEW" | "APPROVED" | "WAIVED" | "STALE";
export const T0 = new Date("2026-01-01T00:00:00Z");

/** One lesson's chain: script -> deck + audio -> video(deck, audio), with the lesson's four approval pointers pointing at it. Ids derive from `k`. */
export function chain(k: string, courseId: string, o: { outline?: string; script?: Status; deck?: Status; audio?: Status; video?: Status } = {}) {
  const ids = { lesson: `L-${k}`, script: `S-${k}`, deck: `D-${k}`, audio: `A-${k}`, video: `V-${k}` };
  (db.lessons as any[]).push({ id: ids.lesson, courseId, moduleId: `M-${k}`, order: 1, title: k, objective: null, duration: null, metadataJson: null, reviewStatus: "PENDING", forkedFromId: null, approvedScriptVersionId: ids.script, approvedSlideDeckVersionId: ids.deck, approvedAudioVersionId: ids.audio, approvedVideoVersionId: ids.video, currentScriptVersionId: ids.script, lastScriptVersionNumber: 1 });
  (db.scriptVersions as any[]).push({ id: ids.script, lessonId: ids.lesson, courseId, outlineVersionId: o.outline ?? "O1", generationJobId: null, version: 1, contentJson: { keep: k }, instructions: null, status: o.script ?? "APPROVED", wordCount: null, durationSeconds: null, approvedAt: null, createdAt: T0, updatedAt: T0 });
  (db.slideDeckVersions as any[]).push({ id: ids.deck, lessonId: ids.lesson, courseId, scriptVersionId: ids.script, generationJobId: null, version: 1, slideJson: { slides: [k] }, instructions: null, status: o.deck ?? "APPROVED", pptxArtifactId: null, pptxMimeType: null, pptxFileSize: null, pptxRenderedAt: null, approvedAt: null, createdAt: T0, updatedAt: T0 });
  (db.audioVersions as any[]).push({ id: ids.audio, lessonId: ids.lesson, courseId, scriptVersionId: ids.script, generationJobId: null, version: 1, voiceId: null, voiceSettingsJson: null, instructions: null, durationSeconds: 1, audioArtifactId: null, audioMimeType: null, audioFileSize: null, audioGeneratedAt: null, status: o.audio ?? "APPROVED", approvedAt: null, createdAt: T0, updatedAt: T0 });
  (db.videoVersions as any[]).push({ id: ids.video, lessonId: ids.lesson, courseId, deckVersionId: ids.deck, audioVersionId: ids.audio, generationJobId: null, version: 1, settingsJson: null, durationSeconds: 1, videoArtifactId: null, videoMimeType: null, videoFileSize: null, videoGeneratedAt: null, status: o.video ?? "APPROVED", approvedAt: null, createdAt: T0, updatedAt: T0 });
  return ids;
}

/** An additional version of one kind for an existing lesson (a candidate for approval). */
export function extra(kind: "script" | "deck" | "audio" | "video", id: string, base: ReturnType<typeof chain>, courseId: string, status: Status = "IN_REVIEW", pin: { deck?: string; audio?: string; script?: string } = {}) {
  const common = { id, lessonId: base.lesson, courseId, generationJobId: null, version: 2, status, approvedAt: null, createdAt: T0, updatedAt: T0 };
  if (kind === "script") (db.scriptVersions as any[]).push({ ...common, outlineVersionId: "O1", contentJson: {}, instructions: null, wordCount: null, durationSeconds: null });
  if (kind === "deck") (db.slideDeckVersions as any[]).push({ ...common, scriptVersionId: pin.script ?? base.script, slideJson: { slides: [] }, instructions: null, pptxArtifactId: null, pptxMimeType: null, pptxFileSize: null, pptxRenderedAt: null });
  if (kind === "audio") (db.audioVersions as any[]).push({ ...common, scriptVersionId: pin.script ?? base.script, voiceId: null, voiceSettingsJson: null, instructions: null, durationSeconds: 1, audioArtifactId: null, audioMimeType: null, audioFileSize: null, audioGeneratedAt: null });
  if (kind === "video") (db.videoVersions as any[]).push({ ...common, deckVersionId: pin.deck ?? base.deck, audioVersionId: pin.audio ?? base.audio, settingsJson: null, durationSeconds: 1, videoArtifactId: null, videoMimeType: null, videoFileSize: null, videoGeneratedAt: null });
  return id;
}

const statusOf = (rows: any[], id: string): string => rows.find((r) => r.id === id)?.status;
export const statusOfScript = (id: string) => statusOf(db.scriptVersions as any[], id);
export const statusOfDeck = (id: string) => statusOf(db.slideDeckVersions as any[], id);
export const statusOfAudio = (id: string) => statusOf(db.audioVersions as any[], id);
export const statusOfVideo = (id: string) => statusOf(db.videoVersions as any[], id);
export const pointers = (lessonId: string) => {
  const l = (db.lessons as any[]).find((x) => x.id === lessonId);
  return { script: l.approvedScriptVersionId, deck: l.approvedSlideDeckVersionId, audio: l.approvedAudioVersionId, video: l.approvedVideoVersionId };
};
export function seedCourse(id = "c1", workspaceId = "w1") {
  (db.courses as any[]).push({ id, workspaceId, title: "t", status: "IN_PROGRESS", archivedAt: null });
}
