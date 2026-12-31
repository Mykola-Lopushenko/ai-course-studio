import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type {
  AddOutlineLessonInput,
  AddOutlineModuleInput,
  AddOutlineTopicInput,
  EditOutlineLessonInput,
  EditOutlineModuleInput,
  EditOutlineTopicInput,
  OutlineImpact,
  OutlineQualityWarning,
  OutlineVersion,
} from "@ai-course-builder/shared";
import { apiFetch } from "@/lib/api-client";

export const outlineVersionsKey = (courseId: string) => ["outline-versions", courseId] as const;
export const outlineVersionKey = (courseId: string, versionId: string) =>
  ["outline-version", courseId, versionId] as const;
export const currentOutlineVersionKey = (courseId: string) => ["outline-version-current", courseId] as const;
export const outlineQualityWarningsKey = (courseId: string, versionId: string) =>
  ["outline-quality-warnings", courseId, versionId] as const;
export const moduleImpactKey = (courseId: string, moduleId: string) =>
  ["outline-module-impact", courseId, moduleId] as const;
export const lessonImpactKey = (courseId: string, lessonId: string) =>
  ["outline-lesson-impact", courseId, lessonId] as const;

export function useOutlineVersions(courseId: string) {
  return useQuery({
    queryKey: outlineVersionsKey(courseId),
    queryFn: () => apiFetch<{ versions: OutlineVersion[] }>(`/api/courses/${courseId}/outline-versions`),
  });
}

export function useOutlineVersion(courseId: string, versionId: string | undefined) {
  return useQuery({
    queryKey: outlineVersionKey(courseId, versionId ?? ""),
    queryFn: () => apiFetch<{ version: OutlineVersion }>(`/api/courses/${courseId}/outline-versions/${versionId}`),
    enabled: Boolean(versionId),
  });
}

/**
 * The "current" endpoint returns { outline } (not { version }) - see
 * outline.controller.ts's `current` handler - distinct from the plain
 * list/get endpoints which return { version(s) }.
 */
export function useCurrentOutlineVersion(courseId: string) {
  return useQuery({
    queryKey: currentOutlineVersionKey(courseId),
    queryFn: () =>
      apiFetch<{ outline: OutlineVersion | null }>(`/api/courses/${courseId}/outline-versions/current`),
  });
}

/**
 * Task 10 (Outline Workspace): the required coverage/duplicate-
 * objective/duration-tolerance quality-check warnings for one outline
 * version - always non-blocking (see outlineQualityWarningSchema's doc
 * comment), surfaced in the workspace alongside staleness warnings.
 */
export function useOutlineQualityWarnings(courseId: string, versionId: string | undefined) {
  return useQuery({
    queryKey: outlineQualityWarningsKey(courseId, versionId ?? ""),
    queryFn: () =>
      apiFetch<{ warnings: OutlineQualityWarning[] }>(
        `/api/courses/${courseId}/outline-versions/${versionId}/quality-warnings`,
      ),
    enabled: Boolean(versionId),
  });
}

/**
 * Task 10, decision 10: the dependency-impact preview ("which lessons/
 * scripts/slides would be affected") for one module - fetched on demand
 * (e.g. when opening a regenerate/delete confirmation), not eagerly for
 * every module in the outline.
 */
export function useModuleImpact(courseId: string, moduleId: string | undefined) {
  return useQuery({
    queryKey: moduleImpactKey(courseId, moduleId ?? ""),
    queryFn: () => apiFetch<{ impact: OutlineImpact }>(`/api/courses/${courseId}/outline/modules/${moduleId}/impact`),
    enabled: Boolean(moduleId),
  });
}

export function useLessonImpact(courseId: string, lessonId: string | undefined) {
  return useQuery({
    queryKey: lessonImpactKey(courseId, lessonId ?? ""),
    queryFn: () => apiFetch<{ impact: OutlineImpact }>(`/api/courses/${courseId}/outline/lessons/${lessonId}/impact`),
    enabled: Boolean(lessonId),
  });
}

function useInvalidateOutline(courseId: string, versionId: string) {
  const queryClient = useQueryClient();
  return () => {
    queryClient.invalidateQueries({ queryKey: outlineVersionKey(courseId, versionId) });
    queryClient.invalidateQueries({ queryKey: outlineVersionsKey(courseId) });
    queryClient.invalidateQueries({ queryKey: currentOutlineVersionKey(courseId) });
  };
}

/**
 * Task 10 (Outline Workspace): shared invalidation for every module/
 * lesson/topic CRUD/reorder/review mutation below. These always operate on
 * "the course's current editable draft" (resolveDraftForEditing on the
 * backend may fork a brand-new draft OutlineVersion the first time an
 * approved outline is edited - see outline.service.ts), so unlike
 * approve/waive (which act on one already-known versionId) these don't
 * have a versionId to scope invalidation to up front; the broader
 * outline-versions list and the current-version query are what every
 * panel reading outline content actually renders from.
 */
function useInvalidateCurrentOutline(courseId: string) {
  const queryClient = useQueryClient();
  return () => {
    queryClient.invalidateQueries({ queryKey: currentOutlineVersionKey(courseId) });
    queryClient.invalidateQueries({ queryKey: outlineVersionsKey(courseId) });
  };
}

export function useApproveOutlineVersion(courseId: string, versionId: string) {
  const invalidate = useInvalidateOutline(courseId, versionId);
  return useMutation({
    mutationFn: () =>
      apiFetch<{ version: OutlineVersion }>(`/api/courses/${courseId}/outline-versions/${versionId}/approve`, {
        method: "POST",
      }),
    onSuccess: invalidate,
  });
}

/**
 * Explicit STALE -> WAIVED transition: used when an approved outline has
 * been marked STALE by an upstream strategy/research/brief change, and the
 * user decides to proceed with it anyway rather than regenerating the
 * outline - same convention as useStrategy.ts's useWaiveStrategyVersion.
 */
export function useWaiveOutlineVersion(courseId: string, versionId: string) {
  const invalidate = useInvalidateOutline(courseId, versionId);
  return useMutation({
    mutationFn: () =>
      apiFetch<{ version: OutlineVersion }>(`/api/courses/${courseId}/outline-versions/${versionId}/waive`, {
        method: "POST",
      }),
    onSuccess: invalidate,
  });
}

/**
 * Task 10 (Outline Workspace), decision 11: restores a past OutlineVersion
 * by forking a fresh draft from it (mirrors scripts.ts's own restore
 * convention) - never mutates history in place.
 */
export function useRestoreOutlineVersion(courseId: string) {
  const invalidate = useInvalidateCurrentOutline(courseId);
  return useMutation({
    mutationFn: (versionId: string) =>
      apiFetch<{ version: OutlineVersion }>(`/api/courses/${courseId}/outline-versions/${versionId}/restore`, {
        method: "POST",
      }),
    onSuccess: invalidate,
  });
}

// --- Module CRUD/reorder/review --------------------------------------------

/**
 * Task 10, decision 15: manual field edits. Partial input - only changed
 * fields need to be sent (see editOutlineModuleInputSchema's doc comment).
 * Consumes no AI credits; never touches the generation/quote/job pipeline.
 */
export function useEditOutlineModule(courseId: string) {
  const invalidate = useInvalidateCurrentOutline(courseId);
  return useMutation({
    mutationFn: ({ moduleId, input }: { moduleId: string; input: EditOutlineModuleInput }) =>
      apiFetch<{ version: OutlineVersion }>(`/api/courses/${courseId}/outline/modules/${moduleId}`, {
        method: "PATCH",
        body: JSON.stringify(input),
      }),
    onSuccess: invalidate,
  });
}

export function useAddOutlineModule(courseId: string) {
  const invalidate = useInvalidateCurrentOutline(courseId);
  return useMutation({
    mutationFn: (input: AddOutlineModuleInput) =>
      apiFetch<{ version: OutlineVersion }>(`/api/courses/${courseId}/outline/modules`, {
        method: "POST",
        body: JSON.stringify(input),
      }),
    onSuccess: invalidate,
  });
}

export function useDeleteOutlineModule(courseId: string) {
  const invalidate = useInvalidateCurrentOutline(courseId);
  return useMutation({
    mutationFn: (moduleId: string) =>
      apiFetch<{ version: OutlineVersion }>(`/api/courses/${courseId}/outline/modules/${moduleId}`, {
        method: "DELETE",
      }),
    onSuccess: invalidate,
  });
}

export function useReorderOutlineModules(courseId: string) {
  const invalidate = useInvalidateCurrentOutline(courseId);
  return useMutation({
    mutationFn: (orderedIds: string[]) =>
      apiFetch<{ version: OutlineVersion }>(`/api/courses/${courseId}/outline/modules/reorder`, {
        method: "POST",
        body: JSON.stringify({ orderedIds }),
      }),
    onSuccess: invalidate,
  });
}

/**
 * Task 10, decision 7: the module-level review-state toggle (PENDING <->
 * APPROVED). Independent of OutlineVersion.status/approve-waive above.
 */
export function useSetModuleReviewStatus(courseId: string) {
  const invalidate = useInvalidateCurrentOutline(courseId);
  return useMutation({
    mutationFn: ({ moduleId, approved }: { moduleId: string; approved: boolean }) =>
      apiFetch<{ version: OutlineVersion }>(`/api/courses/${courseId}/outline/modules/${moduleId}/review`, {
        method: "POST",
        body: JSON.stringify({ approved }),
      }),
    onSuccess: invalidate,
  });
}

// --- Lesson CRUD/reorder/review ---------------------------------------------

export function useEditOutlineLesson(courseId: string) {
  const invalidate = useInvalidateCurrentOutline(courseId);
  return useMutation({
    mutationFn: ({ lessonId, input }: { lessonId: string; input: EditOutlineLessonInput }) =>
      apiFetch<{ version: OutlineVersion }>(`/api/courses/${courseId}/outline/lessons/${lessonId}`, {
        method: "PATCH",
        body: JSON.stringify(input),
      }),
    onSuccess: invalidate,
  });
}

export function useAddOutlineLesson(courseId: string) {
  const invalidate = useInvalidateCurrentOutline(courseId);
  return useMutation({
    mutationFn: ({ moduleId, input }: { moduleId: string; input: AddOutlineLessonInput }) =>
      apiFetch<{ version: OutlineVersion }>(`/api/courses/${courseId}/outline/modules/${moduleId}/lessons`, {
        method: "POST",
        body: JSON.stringify(input),
      }),
    onSuccess: invalidate,
  });
}

export function useDeleteOutlineLesson(courseId: string) {
  const invalidate = useInvalidateCurrentOutline(courseId);
  return useMutation({
    mutationFn: (lessonId: string) =>
      apiFetch<{ version: OutlineVersion }>(`/api/courses/${courseId}/outline/lessons/${lessonId}`, {
        method: "DELETE",
      }),
    onSuccess: invalidate,
  });
}

export function useReorderOutlineLessons(courseId: string) {
  const invalidate = useInvalidateCurrentOutline(courseId);
  return useMutation({
    mutationFn: ({ moduleId, orderedIds }: { moduleId: string; orderedIds: string[] }) =>
      apiFetch<{ version: OutlineVersion }>(`/api/courses/${courseId}/outline/modules/${moduleId}/lessons/reorder`, {
        method: "POST",
        body: JSON.stringify({ orderedIds }),
      }),
    onSuccess: invalidate,
  });
}

export function useSetLessonReviewStatus(courseId: string) {
  const invalidate = useInvalidateCurrentOutline(courseId);
  return useMutation({
    mutationFn: ({ lessonId, approved }: { lessonId: string; approved: boolean }) =>
      apiFetch<{ version: OutlineVersion }>(`/api/courses/${courseId}/outline/lessons/${lessonId}/review`, {
        method: "POST",
        body: JSON.stringify({ approved }),
      }),
    onSuccess: invalidate,
  });
}

// --- Topic CRUD/reorder (manual-only, decision 8) ---------------------------

export function useEditOutlineTopic(courseId: string) {
  const invalidate = useInvalidateCurrentOutline(courseId);
  return useMutation({
    mutationFn: ({ topicId, input }: { topicId: string; input: EditOutlineTopicInput }) =>
      apiFetch<{ version: OutlineVersion }>(`/api/courses/${courseId}/outline/topics/${topicId}`, {
        method: "PATCH",
        body: JSON.stringify(input),
      }),
    onSuccess: invalidate,
  });
}

export function useAddOutlineTopic(courseId: string) {
  const invalidate = useInvalidateCurrentOutline(courseId);
  return useMutation({
    mutationFn: ({ lessonId, input }: { lessonId: string; input: AddOutlineTopicInput }) =>
      apiFetch<{ version: OutlineVersion }>(`/api/courses/${courseId}/outline/lessons/${lessonId}/topics`, {
        method: "POST",
        body: JSON.stringify(input),
      }),
    onSuccess: invalidate,
  });
}

export function useDeleteOutlineTopic(courseId: string) {
  const invalidate = useInvalidateCurrentOutline(courseId);
  return useMutation({
    mutationFn: (topicId: string) =>
      apiFetch<{ version: OutlineVersion }>(`/api/courses/${courseId}/outline/topics/${topicId}`, {
        method: "DELETE",
      }),
    onSuccess: invalidate,
  });
}

export function useReorderOutlineTopics(courseId: string) {
  const invalidate = useInvalidateCurrentOutline(courseId);
  return useMutation({
    mutationFn: ({ lessonId, orderedIds }: { lessonId: string; orderedIds: string[] }) =>
      apiFetch<{ version: OutlineVersion }>(`/api/courses/${courseId}/outline/lessons/${lessonId}/topics/reorder`, {
        method: "POST",
        body: JSON.stringify({ orderedIds }),
      }),
    onSuccess: invalidate,
  });
}
