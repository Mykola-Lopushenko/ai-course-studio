import type { Request, Response } from "express";
import {
  createCourseQuickSchema,
  updateCourseIntakeSchema,
  completeCourseIntakeSchema,
  listCoursesQuerySchema,
  completedIntakeRequestSchema,
} from "@ai-course-builder/shared";
import { HttpError } from "../../middleware/errorHandler";
import { getPrimaryWorkspaceId } from "../identity/identity.service";
import {
  listCourses,
  createQuickCourse,
  updateCourseIntake,
  completeCourseIntake,
  archiveCourse,
  restoreCourse,
  deleteCourse,
  toCourseSummary,
  toCourseDetail,
} from "./courses.service";
import { getCourseDetailWithIntake, saveCompletedIntake } from "./courses.completedIntake.service";

function requireUserId(req: Request): string {
  if (!req.user) {
    throw new HttpError(401, "Not authenticated");
  }
  return req.user.id;
}

export async function list(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const query = listCoursesQuerySchema.parse(req.query);
  const courses = await listCourses(workspaceId, query);
  res.json({ courses });
}

export async function createQuick(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const input = createCourseQuickSchema.parse(req.body);
  const course = await createQuickCourse(workspaceId, input.title);
  res.status(201).json({ course: toCourseDetail(course) });
}

export async function getById(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  // UX-3C.5A.3: the CourseDetail and its additive `intake` metadata come from ONE consistent read (REPEATABLE READ, no row lock).
  const course = await getCourseDetailWithIntake(workspaceId, req.params.id);
  res.json({ course });
}

export async function updateIntake(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const input = updateCourseIntakeSchema.parse(req.body);
  const course = await updateCourseIntake(workspaceId, req.params.id, input);
  res.json({ course: toCourseDetail(course) });
}

export async function saveCompletedIntakeHandler(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const input = completedIntakeRequestSchema.parse(req.body);
  const result = await saveCompletedIntake({ workspaceId, courseId: req.params.id, request: input });
  res.json(result);
}

export async function completeIntake(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const input = completeCourseIntakeSchema.parse(req.body);
  const course = await completeCourseIntake(workspaceId, req.params.id, input);
  res.json({ course: toCourseDetail(course) });
}

export async function archive(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const course = await archiveCourse(workspaceId, req.params.id);
  res.json({ course: toCourseSummary(course) });
}

export async function restore(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const course = await restoreCourse(workspaceId, req.params.id);
  res.json({ course: toCourseSummary(course) });
}

export async function remove(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  await deleteCourse(workspaceId, req.params.id);
  res.status(204).send();
}
