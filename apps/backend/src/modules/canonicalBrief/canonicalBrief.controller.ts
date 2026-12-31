import type { Request, Response } from "express";
import {
  decideRecommendationSchema,
  answerClarificationQuestionSchema,
  confirmCanonicalBriefRequestSchema,
  discardCanonicalDraftRequestSchema,
  hideCanonicalBriefFromHistoryRequestSchema,
  resolveOutcomesConflictRequestSchema,
  saveLearningOutcomesRequestSchema,
} from "@ai-course-builder/shared";
import { HttpError } from "../../middleware/errorHandler";
import { getPrimaryWorkspaceId } from "../identity/identity.service";
import {
  getCurrentCanonicalBrief,
  decideRecommendation,
  answerClarificationQuestion,
  confirmCanonicalBrief,
} from "./canonicalBrief.service";
import { getCanonicalBriefFreshness } from "./canonicalBrief.freshness";
import {
  discardCanonicalDraft,
  hideCanonicalBriefFromHistory,
  getCanonicalBriefVersionDetail,
  getCanonicalBriefVersions,
  resolveOutcomesConflict,
  saveLearningOutcomes,
} from "./canonicalBrief.draft";

function requireUserId(req: Request): string {
  if (!req.user) {
    throw new HttpError(401, "Not authenticated");
  }
  return req.user.id;
}

export async function getCurrent(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const canonicalBrief = await getCurrentCanonicalBrief(workspaceId, req.params.courseId);
  res.json({ canonicalBrief });
}

export async function decideRecommendationHandler(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const input = decideRecommendationSchema.parse(req.body);
  const decision = await decideRecommendation(
    workspaceId,
    req.params.courseId,
    req.params.versionId,
    req.params.decisionId,
    input,
  );
  res.json({ decision });
}

export async function answerQuestionHandler(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const input = answerClarificationQuestionSchema.parse(req.body);
  const question = await answerClarificationQuestion(
    workspaceId,
    req.params.courseId,
    req.params.versionId,
    req.params.questionId,
    input,
  );
  res.json({ question });
}

export async function confirm(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  // Required body (FIX1/FIX2): { expectedRevision } - the revision the reviewer saw. An absent or invalid body is a 400; there is no legacy unguarded confirm.
  const input = confirmCanonicalBriefRequestSchema.parse(req.body);
  const canonicalBrief = await confirmCanonicalBrief(workspaceId, req.params.courseId, req.params.versionId, input);
  res.json({ canonicalBrief });
}

/** GET /canonical-brief/versions - compact, owner-scoped history (read-only; archived courses stay readable). */
export async function getVersions(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const rawBefore = req.query.before;
  const parsedBefore = rawBefore === undefined ? undefined : Number(rawBefore);
  if (parsedBefore !== undefined && (!Number.isInteger(parsedBefore) || parsedBefore < 1)) throw new HttpError(400, "before must be a positive integer version number");
  const history = await getCanonicalBriefVersions(workspaceId, req.params.courseId, { before: parsedBefore });
  res.json({ history });
}

/** GET /canonical-brief/versions/:versionId - one historical version, course-scoped (read-only). */
export async function getVersion(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const canonicalBrief = await getCanonicalBriefVersionDetail(workspaceId, req.params.courseId, req.params.versionId);
  res.json({ canonicalBrief });
}

/** PUT /canonical-brief/outcomes - non-paid manual Learning Outcomes edit (creates the replacement draft on the first save). */
export async function saveOutcomes(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const input = saveLearningOutcomesRequestSchema.parse(req.body);
  const result = await saveLearningOutcomes(workspaceId, req.params.courseId, input);
  res.json(result);
}

/** POST /canonical-brief/:versionId/discard - discard an unconfirmed draft (history is preserved). */
export async function discardDraft(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const input = discardCanonicalDraftRequestSchema.parse(req.body);
  const result = await discardCanonicalDraft(workspaceId, req.params.courseId, req.params.versionId, input);
  res.json(result);
}

/** POST /canonical-brief/:versionId/hide-from-history - remove a superseded or discarded version from the VISIBLE history (a visibility flag; the record is retained). */
export async function hideFromHistory(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  hideCanonicalBriefFromHistoryRequestSchema.parse(req.body ?? {});
  const result = await hideCanonicalBriefFromHistory(workspaceId, req.params.courseId, req.params.versionId);
  res.json(result);
}

/** POST /canonical-brief/:versionId/outcomes-conflict/resolution - explicit resolution of a Learning Outcomes seed conflict. */
export async function resolveConflict(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const input = resolveOutcomesConflictRequestSchema.parse(req.body);
  const result = await resolveOutcomesConflict(workspaceId, req.params.courseId, req.params.versionId, input);
  res.json(result);
}

export async function getFreshness(req: Request, res: Response) {
  const workspaceId = await getPrimaryWorkspaceId(requireUserId(req));
  const freshness = await getCanonicalBriefFreshness(workspaceId, req.params.courseId);
  res.json({ freshness });
}
