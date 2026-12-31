import type { Request, Response } from "express";
import {
  addOutlineLessonInputSchema,
  addOutlineModuleInputSchema,
  addOutlineTopicInputSchema,
  editOutlineLessonInputSchema,
  editOutlineModuleInputSchema,
  editOutlineTopicInputSchema,
  outlineApprovalInputSchema,
  reorderInputSchema,
} from "@ai-course-builder/shared";
import { HttpError } from "../../middleware/errorHandler";
import { getPrimaryWorkspaceId } from "../identity/identity.service";
import {
  listOutlineVersions,
  getOutlineVersion,
  getCurrentOutlineVersion,
  approveOutlineVersion,
  waiveOutlineVersion,
  editOutlineModule,
  addOutlineModule,
  deleteOutlineModule,
  reorderOutlineModules,
  editOutlineLesson,
  addOutlineLesson,
  deleteOutlineLesson,
  reorderOutlineLessons,
  editOutlineTopic,
  addOutlineTopic,
  deleteOutlineTopic,
  reorderOutlineTopics,
  setModuleReviewStatus,
  setLessonReviewStatus,
  restoreOutlineVersion,
  getModuleImpact,
  getLessonImpact,
  getOutlineQualityWarnings,
} from "./outline.service";

function requireUserId(req: Request): string {
  if (!req.user) {
    throw new HttpError(401, "Not authenticated");
  }
  return req.user.id;
}

export async function list(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const versions = await listOutlineVersions(workspaceId, req.params.courseId);
  res.json({ versions });
}

export async function get(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const version = await getOutlineVersion(workspaceId, req.params.courseId, req.params.versionId);
  res.json({ version });
}

export async function current(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const outline = await getCurrentOutlineVersion(workspaceId, req.params.courseId);
  res.json({ outline });
}

export async function approveHandler(req: Request, res: Response) {
  const userId = requireUserId(req);
  const workspaceId = await getPrimaryWorkspaceId(userId);
  const input = outlineApprovalInputSchema.parse(req.body ?? {});
  const version = await approveOutlineVersion(workspaceId, req.params.courseId, req.params.versionId, userId, input.comment);
  res.json({ version });
}

export async function waiveHandler(req: Request, res: Response) {
  const userId = requireUserId(req);
  const workspaceId = await getPrimaryWorkspaceId(userId);
  const input = outlineApprovalInputSchema.parse(req.body ?? {});
  const version = await waiveOutlineVersion(workspaceId, req.params.courseId, req.params.versionId, userId, input.comment);
  res.json({ version });
}

// Task 10 (Outline Workspace). No POST .../modules/:moduleId/regenerate or
// .../lessons/:lessonId/regenerate route here - targeted regeneration goes
// through the existing generic generation-quote/generation-job endpoints
// (stage: "outline_module" / "outline_lesson", stageInput: { moduleId |
// lessonId, instructions? }), exactly like script/slides generation
// (decision 9: "use the existing backend quote/estimate infrastructure").

export async function restoreHandler(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const version = await restoreOutlineVersion(workspaceId, req.params.courseId, req.params.versionId);
  res.json({ version });
}

export async function qualityWarningsHandler(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const warnings = await getOutlineQualityWarnings(workspaceId, req.params.courseId, req.params.versionId);
  res.json({ warnings });
}

// --- Module CRUD/reorder/review -------------------------------------------

export async function editModuleHandler(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const input = editOutlineModuleInputSchema.parse(req.body);
  const version = await editOutlineModule(workspaceId, req.params.courseId, req.params.moduleId, input);
  res.json({ version });
}

export async function addModuleHandler(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const input = addOutlineModuleInputSchema.parse(req.body);
  const version = await addOutlineModule(workspaceId, req.params.courseId, input);
  res.status(201).json({ version });
}

export async function deleteModuleHandler(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const version = await deleteOutlineModule(workspaceId, req.params.courseId, req.params.moduleId);
  res.json({ version });
}

export async function reorderModulesHandler(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const input = reorderInputSchema.parse(req.body);
  const version = await reorderOutlineModules(workspaceId, req.params.courseId, input.orderedIds);
  res.json({ version });
}

export async function moduleReviewHandler(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const approved = Boolean((req.body ?? {}).approved);
  const version = await setModuleReviewStatus(workspaceId, req.params.courseId, req.params.moduleId, approved);
  res.json({ version });
}

export async function moduleImpactHandler(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const impact = await getModuleImpact(workspaceId, req.params.courseId, req.params.moduleId);
  res.json({ impact });
}

// --- Lesson CRUD/reorder/review --------------------------------------------

export async function editLessonHandler(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const input = editOutlineLessonInputSchema.parse(req.body);
  const version = await editOutlineLesson(workspaceId, req.params.courseId, req.params.lessonId, input);
  res.json({ version });
}

export async function addLessonHandler(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const input = addOutlineLessonInputSchema.parse(req.body);
  const version = await addOutlineLesson(workspaceId, req.params.courseId, req.params.moduleId, input);
  res.status(201).json({ version });
}

export async function deleteLessonHandler(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const version = await deleteOutlineLesson(workspaceId, req.params.courseId, req.params.lessonId);
  res.json({ version });
}

export async function reorderLessonsHandler(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const input = reorderInputSchema.parse(req.body);
  const version = await reorderOutlineLessons(workspaceId, req.params.courseId, req.params.moduleId, input.orderedIds);
  res.json({ version });
}

export async function lessonReviewHandler(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const approved = Boolean((req.body ?? {}).approved);
  const version = await setLessonReviewStatus(workspaceId, req.params.courseId, req.params.lessonId, approved);
  res.json({ version });
}

export async function lessonImpactHandler(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const impact = await getLessonImpact(workspaceId, req.params.courseId, req.params.lessonId);
  res.json({ impact });
}

// --- Topic CRUD/reorder ------------------------------------------------------

export async function editTopicHandler(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const input = editOutlineTopicInputSchema.parse(req.body);
  const version = await editOutlineTopic(workspaceId, req.params.courseId, req.params.topicId, input);
  res.json({ version });
}

export async function addTopicHandler(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const input = addOutlineTopicInputSchema.parse(req.body);
  const version = await addOutlineTopic(workspaceId, req.params.courseId, req.params.lessonId, input);
  res.status(201).json({ version });
}

export async function deleteTopicHandler(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const version = await deleteOutlineTopic(workspaceId, req.params.courseId, req.params.topicId);
  res.json({ version });
}

export async function reorderTopicsHandler(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const input = reorderInputSchema.parse(req.body);
  const version = await reorderOutlineTopics(workspaceId, req.params.courseId, req.params.lessonId, input.orderedIds);
  res.json({ version });
}
