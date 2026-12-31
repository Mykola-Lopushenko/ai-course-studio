import type { Prisma, StageStatus } from "@prisma/client";
import { staleDependentsForScriptVersions } from "./downstreamStaleness";

type Tx = Prisma.TransactionClient;

/**
 * UX-3C.5A.4B.5.6 (F51 / F52; D71, D72, D73). ONE multi-generation dependency invalidation shared by Outline APPROVAL and Outline WAIVER (both call
 * `setApprovedOutlineVersion`). It replaces the former "compare only the immediately replaced Outline" cascade.
 *
 * WHY. A ScriptVersion stays attached to the Lesson row it was generated for (an Outline generation's own row, never re-pointed). A fork copies lessons into NEW rows with
 * `forkedFromId = old.id`. The old cascade compared only the previous approved outline with the new one and matched `ScriptVersion.lessonId` against the PREVIOUS generation's
 * lesson ids, so after O0 -> O1 (unchanged) -> O2 (changed) an O0 script (lessonId in O0) was never matched and stayed live. The fallback for an outline without lineage likewise
 * staled only scripts of the immediately previous version.
 *
 * WHAT IT DOES. At each approval / waiver of outline N, for EVERY live script (IN_REVIEW / APPROVED / WAIVED) of the course:
 *   1. the script's original basis is its own persisted Lesson row L (and that row's Module); a missing L, or an L whose module belongs to another outline than `script.outlineVersionId`,
 *      is contradictory evidence and fails closed (stale);
 *   2. L's descendants in N are resolved by `forkedFromId` lineage ONLY (never titles, positions or unrelated ids), across any number of generations, without a depth limit; a cycle,
 *      a descendant with a missing module, or a lesson that has a child in ANOTHER course is contradictory lineage and fails closed;
 *   3. no descendant = the lesson was removed (stale); more than one = ambiguous (stale); exactly one = compare the original basis with it by the D72 signature.
 * Only live scripts are ever updated, so a STALE version is never resurrected. Downstream decks, audio and videos reuse the existing cascade (staleDependentsForScriptVersions).
 *
 * D72 EQUIVALENCE (the actual script generation inputs, scripts.service.ts buildScriptInputSnapshot / prompts/script.ts): lesson title, objective, duration (target length), the ordered topic
 * titles, and the RESOLVED module title. NOT compared: outline title (explicit product decision), module objective / duration / order, lesson order, review status, metadata, and the
 * identity of the module (a move between modules with the same title preserves the dependency). The signature is structured canonical JSON, never delimiter concatenation.
 * Existing normalisation is preserved: a null objective equals "", a null duration equals "" (String(duration ?? "")), topics are ordered by `order`.
 *
 * IMMUTABILITY OF THE BASIS (verified): the Lesson / Module / Topic rows of an APPROVED, WAIVED or STALE outline version are not edited in place. Every editor goes through
 * `resolveDraftForEditingInTx` (in place only when the latest version is IN_REVIEW, otherwise a fork), and the in-place regeneration handlers are reached only after
 * `assertCompletionConsistency` requires an IN_REVIEW outline version under the Course lock. Scripts exist only for lessons of an approved outline, so a script's basis rows are immutable.
 *
 * D73. The new rule evaluates ALL live scripts against the newly approved outline, so a previously escaped script is invalidated at the NEXT approval or waiver. There is NO backfill.
 */

export interface PlanLesson {
  id: string;
  moduleId: string;
  title: string;
  objective: string | null;
  duration: number | null;
  forkedFromId: string | null;
}
export interface PlanModule {
  id: string;
  outlineVersionId: string;
  title: string;
}
export interface PlanTopic {
  lessonId: string;
  order: number;
  title: string;
}
export interface PlanScript {
  id: string;
  lessonId: string;
  outlineVersionId: string;
}

export type InvalidationReason =
  | "BASIS_LESSON_MISSING"
  | "BASIS_MODULE_MISSING"
  | "BASIS_OUTLINE_CONTRADICTION"
  | "LINEAGE_CONTRADICTION"
  | "LINEAGE_CYCLE"
  | "LESSON_REMOVED"
  | "LINEAGE_AMBIGUOUS"
  | "CONTENT_CHANGED";

export interface InvalidationVerdict {
  scriptId: string;
  reason: InvalidationReason | null; // null = preserved
}

/** The structured, canonical D72 signature of ONE lesson as it is consumed by script generation. Fixed key order; arrays preserve topic order. */
export function lessonDependencySignature(lesson: Pick<PlanLesson, "title" | "objective" | "duration">, moduleTitle: string, topics: readonly PlanTopic[]): string {
  const ordered = topics
    .slice()
    .sort((a, b) => a.order - b.order || (a.title < b.title ? -1 : a.title > b.title ? 1 : 0))
    .map((t) => t.title);
  return JSON.stringify({ title: lesson.title, objective: lesson.objective ?? "", duration: String(lesson.duration ?? ""), moduleTitle, topics: ordered });
}

export interface PlanInput {
  newOutlineVersionId: string;
  scripts: readonly PlanScript[];
  lessons: readonly PlanLesson[];
  modules: readonly PlanModule[];
  topics: readonly PlanTopic[];
  /** Lesson ids that have at least one child (forkedFromId) belonging to ANOTHER course: contradictory lineage for anything that reaches them. */
  contradictoryParentIds?: ReadonlySet<string>;
}

/** PURE and bounded: one pass of indexes, then an iterative lineage walk per script (each lesson is visited at most once per script). */
export function planOutlineInvalidation(input: PlanInput): InvalidationVerdict[] {
  const lessonById = new Map(input.lessons.map((l) => [l.id, l]));
  const moduleById = new Map(input.modules.map((m) => [m.id, m]));
  const topicsByLesson = new Map<string, PlanTopic[]>();
  for (const t of input.topics) {
    const list = topicsByLesson.get(t.lessonId);
    if (list) list.push(t);
    else topicsByLesson.set(t.lessonId, [t]);
  }
  const childrenByParent = new Map<string, PlanLesson[]>();
  for (const l of input.lessons) {
    if (!l.forkedFromId) continue;
    const list = childrenByParent.get(l.forkedFromId);
    if (list) list.push(l);
    else childrenByParent.set(l.forkedFromId, [l]);
  }
  const contradictory = input.contradictoryParentIds ?? new Set<string>();
  const sig = (l: PlanLesson, moduleTitle: string) => lessonDependencySignature(l, moduleTitle, topicsByLesson.get(l.id) ?? []);

  return input.scripts.map((script): InvalidationVerdict => {
    const stale = (reason: InvalidationReason): InvalidationVerdict => ({ scriptId: script.id, reason });
    const basis = lessonById.get(script.lessonId);
    if (!basis) return stale("BASIS_LESSON_MISSING");
    const basisModule = moduleById.get(basis.moduleId);
    if (!basisModule) return stale("BASIS_MODULE_MISSING");
    if (basisModule.outlineVersionId !== script.outlineVersionId) return stale("BASIS_OUTLINE_CONTRADICTION");

    // The script's own lesson is already part of the approved outline: nothing to resolve, nothing changed.
    if (basisModule.outlineVersionId === input.newOutlineVersionId) return { scriptId: script.id, reason: null };

    const found: PlanLesson[] = [];
    const visited = new Set<string>([basis.id]);
    const queue: PlanLesson[] = [basis];
    while (queue.length > 0) {
      const node = queue.pop() as PlanLesson;
      if (contradictory.has(node.id)) return stale("LINEAGE_CONTRADICTION");
      for (const child of childrenByParent.get(node.id) ?? []) {
        if (visited.has(child.id)) return stale("LINEAGE_CYCLE");
        visited.add(child.id);
        const childModule = moduleById.get(child.moduleId);
        if (!childModule) return stale("LINEAGE_CONTRADICTION");
        if (childModule.outlineVersionId === input.newOutlineVersionId) found.push(child); // do not expand below the approved outline
        else queue.push(child);
      }
    }
    if (found.length === 0) return stale("LESSON_REMOVED");
    if (found.length > 1) return stale("LINEAGE_AMBIGUOUS");
    const descendant = found[0] as PlanLesson;
    const descendantModule = moduleById.get(descendant.moduleId) as PlanModule;
    return sig(basis, basisModule.title) === sig(descendant, descendantModule.title) ? { scriptId: script.id, reason: null } : stale("CONTENT_CHANGED");
  });
}

const LIVE: StageStatus[] = ["IN_REVIEW", "APPROVED", "WAIVED"];

/**
 * Transaction adapter. The caller already holds the Course lock (approve / waive run in withCourseLockedTransaction). A CONSTANT number of scoped bulk reads (scripts, lessons, modules,
 * topics, cross-course children) feeds the pure planner; there is no per-script or per-lesson query.
 */
export async function invalidateScriptsForApprovedOutline(tx: Tx, courseId: string, newOutlineVersionId: string): Promise<{ staledScriptIds: string[]; verdicts: InvalidationVerdict[] }> {
  const scripts = await tx.scriptVersion.findMany({ where: { courseId, status: { in: LIVE } } });
  if (scripts.length === 0) return { staledScriptIds: [], verdicts: [] };
  const lessons = await tx.lesson.findMany({ where: { courseId } });
  const modules = await tx.module.findMany({ where: { courseId } });
  const lessonIds = lessons.map((l) => l.id);
  const topics = lessonIds.length ? await tx.topic.findMany({ where: { lessonId: { in: lessonIds } } }) : [];
  const children = lessonIds.length ? await tx.lesson.findMany({ where: { forkedFromId: { in: lessonIds } } }) : [];
  const contradictoryParentIds = new Set<string>();
  for (const c of children) if (c.courseId !== courseId && c.forkedFromId) contradictoryParentIds.add(c.forkedFromId);

  const verdicts = planOutlineInvalidation({
    newOutlineVersionId,
    scripts: scripts.map((s) => ({ id: s.id, lessonId: s.lessonId, outlineVersionId: s.outlineVersionId })),
    lessons: lessons.map((l) => ({ id: l.id, moduleId: l.moduleId, title: l.title, objective: l.objective, duration: l.duration, forkedFromId: l.forkedFromId })),
    modules: modules.map((m) => ({ id: m.id, outlineVersionId: m.outlineVersionId, title: m.title })),
    topics: topics.map((t) => ({ lessonId: t.lessonId, order: t.order, title: t.title })),
    contradictoryParentIds,
  });
  const staledScriptIds = verdicts.filter((v) => v.reason !== null).map((v) => v.scriptId);
  if (staledScriptIds.length > 0) {
    // Only live rows are ever written (a STALE row is never touched, so it can never be "resurrected" or re-labelled), then the existing Deck -> Audio -> Video cascade.
    await tx.scriptVersion.updateMany({ where: { id: { in: staledScriptIds }, courseId, status: { in: LIVE } }, data: { status: "STALE" } });
    await staleDependentsForScriptVersions(tx, courseId, staledScriptIds);
  }
  return { staledScriptIds, verdicts };
}
