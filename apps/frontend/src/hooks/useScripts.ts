import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import type { EditScriptInput, ScriptVersion } from "@ai-course-builder/shared";
import { apiFetch } from "@/lib/api-client";

export const scriptVersionsKey = (courseId: string, lessonId: string) =>
  ["script-versions", courseId, lessonId] as const;
export const scriptVersionKey = (courseId: string, lessonId: string, versionId: string) =>
  ["script-version", courseId, lessonId, versionId] as const;
export const currentScriptKey = (courseId: string, lessonId: string) =>
  ["script-version-current", courseId, lessonId] as const;

export function useScriptVersions(courseId: string, lessonId: string) {
  return useQuery({
    queryKey: scriptVersionsKey(courseId, lessonId),
    queryFn: () =>
      apiFetch<{ versions: ScriptVersion[]; approvedVersionId: string | null }>(
        `/api/courses/${courseId}/lessons/${lessonId}/scripts`,
      ),
  });
}

export function useScriptVersion(courseId: string, lessonId: string, versionId: string | undefined) {
  return useQuery({
    queryKey: scriptVersionKey(courseId, lessonId, versionId ?? ""),
    queryFn: () =>
      apiFetch<{ version: ScriptVersion }>(`/api/courses/${courseId}/lessons/${lessonId}/scripts/${versionId}`),
    enabled: Boolean(versionId),
  });
}

/**
 * The "current" endpoint returns { script } (not { version }) - see
 * scripts.controller.ts's `current` handler - mirroring outline's
 * current/{outline} naming.
 */
export function useCurrentScript(courseId: string, lessonId: string) {
  return useQuery({
    queryKey: currentScriptKey(courseId, lessonId),
    queryFn: () =>
      apiFetch<{ script: ScriptVersion | null }>(`/api/courses/${courseId}/lessons/${lessonId}/scripts/current`),
  });
}

/**
 * Fans the same "current script" query/endpoint useCurrentScript uses out
 * across several lessons at once, for a course-level overview (ScriptsPanel)
 * that needs every lesson's script status without a bulk "all scripts for
 * this course" endpoint, which doesn't exist (scripts are scoped per lesson
 * - see scripts.routes.ts). Reuses currentScriptKey, so these results share
 * the query cache with useCurrentScript: opening a lesson's own workspace
 * afterward reads what ScriptsPanel already fetched instead of refetching,
 * and useEditScript/useApproveScriptVersion/useRestoreScriptVersion's
 * existing invalidation of currentScriptKey keeps this view in sync too.
 */
export function useCurrentScriptsForLessons(courseId: string, lessonIds: string[]) {
  return useQueries({
    queries: lessonIds.map((lessonId) => ({
      queryKey: currentScriptKey(courseId, lessonId),
      queryFn: () =>
        apiFetch<{ script: ScriptVersion | null }>(`/api/courses/${courseId}/lessons/${lessonId}/scripts/current`),
    })),
  });
}

function useInvalidateScripts(courseId: string, lessonId: string) {
  const queryClient = useQueryClient();
  return () => {
    queryClient.invalidateQueries({ queryKey: scriptVersionsKey(courseId, lessonId) });
    queryClient.invalidateQueries({ queryKey: currentScriptKey(courseId, lessonId) });
  };
}

/**
 * PATCH .../scripts/current forks a NEW ScriptVersion (and makes it the
 * lesson's new current version) when the submitted content is a real,
 * meaningful change - see script.ts's editScriptInputSchema doc comment
 * and scripts.service.ts's editScriptVersion. A completely unchanged
 * save is a no-op: no new version, no pointer change. Either way, this
 * invalidates the same query keys a newly-generated version would, since
 * the current-script query always needs to reflect the latest write.
 */
export function useEditScript(courseId: string, lessonId: string) {
  const invalidate = useInvalidateScripts(courseId, lessonId);
  return useMutation({
    mutationFn: (input: EditScriptInput) =>
      apiFetch<{ version: ScriptVersion }>(`/api/courses/${courseId}/lessons/${lessonId}/scripts/current`, {
        method: "PATCH",
        body: JSON.stringify(input),
      }),
    onSuccess: invalidate,
  });
}

export function useApproveScriptVersion(courseId: string, lessonId: string) {
  const invalidate = useInvalidateScripts(courseId, lessonId);
  return useMutation({
    mutationFn: (versionId: string) =>
      apiFetch<{ version: ScriptVersion }>(
        `/api/courses/${courseId}/lessons/${lessonId}/scripts/${versionId}/approve`,
        { method: "POST" },
      ),
    // TODO: once useSlides.ts's slide query keys are wired into a panel,
    // an approved script should also invalidate that lesson's slide
    // queries so a "script became outline-ready for slides" transition is
    // picked up without a manual refresh (same cascade shape as
    // useCanonicalBrief.ts's useConfirmCanonicalBrief). Deferred here
    // because no Slides panel consumes useSlides.ts yet in this phase.
    onSuccess: invalidate,
  });
}

/**
 * POST .../scripts/:versionId/restore - TASK "REDESIGN SCRIPT RESTORE -
 * SWITCH CURRENT VERSION INSTEAD OF COPYING IT": Restore no longer forks a
 * new ScriptVersion. It switches which existing version is the lesson's
 * current one (never creating, copying, or renumbering anything), and
 * returns that version. The invalidation below is unchanged and already
 * correct for this: refetching the current-script query picks up the
 * (possibly different) current version, and refetching the version-list
 * query is a no-op in practice (Restore never changes the set of existing
 * versions) but kept for consistency with every other mutation here.
 */
export function useRestoreScriptVersion(courseId: string, lessonId: string) {
  const invalidate = useInvalidateScripts(courseId, lessonId);
  return useMutation({
    mutationFn: (versionId: string) =>
      apiFetch<{ version: ScriptVersion }>(
        `/api/courses/${courseId}/lessons/${lessonId}/scripts/${versionId}/restore`,
        { method: "POST" },
      ),
    onSuccess: invalidate,
  });
}

/**
 * TASK "COMPLETE SCRIPT VERSION HISTORY UX" section 13/20: DELETE .../scripts/:versionId
 * permanently removes one eligible historical draft - same DELETE +
 * onSuccess-invalidate convention as useOutline.ts's
 * useDeleteOutlineTopic. All eligibility rules are enforced server-side
 * (scripts.service.ts's deleteScriptVersion); a 409 from an ineligible
 * version surfaces as this mutation's `error`, same as every other mutation
 * in this file.
 */
export function useDeleteScriptVersion(courseId: string, lessonId: string) {
  const invalidate = useInvalidateScripts(courseId, lessonId);
  return useMutation({
    mutationFn: (versionId: string) =>
      apiFetch<{ deletedVersionId: string }>(
        `/api/courses/${courseId}/lessons/${lessonId}/scripts/${versionId}`,
        { method: "DELETE" },
      ),
    onSuccess: invalidate,
  });
}
