import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { EditSlideDeckInput, SlideDeckVersion } from "@ai-course-builder/shared";
import { apiFetch, API_BASE_URL } from "@/lib/api-client";

export const slideVersionsKey = (courseId: string, lessonId: string) =>
  ["slide-versions", courseId, lessonId] as const;
export const slideVersionKey = (courseId: string, lessonId: string, versionId: string) =>
  ["slide-version", courseId, lessonId, versionId] as const;
export const currentSlideKey = (courseId: string, lessonId: string) =>
  ["slide-version-current", courseId, lessonId] as const;

export function useSlideVersions(courseId: string, lessonId: string) {
  return useQuery({
    queryKey: slideVersionsKey(courseId, lessonId),
    queryFn: () =>
      apiFetch<{ versions: SlideDeckVersion[]; approvedVersionId: string | null }>(
        `/api/courses/${courseId}/lessons/${lessonId}/slides`,
      ),
  });
}

export function useSlideVersion(courseId: string, lessonId: string, versionId: string | undefined) {
  return useQuery({
    queryKey: slideVersionKey(courseId, lessonId, versionId ?? ""),
    queryFn: () =>
      apiFetch<{ version: SlideDeckVersion }>(`/api/courses/${courseId}/lessons/${lessonId}/slides/${versionId}`),
    enabled: Boolean(versionId),
  });
}

/**
 * The "current" endpoint returns { deck } (not { version }) - see
 * slides.controller.ts's `current` handler - mirroring outline's
 * current/{outline} and scripts' current/{script} naming.
 */
export function useCurrentSlideDeck(courseId: string, lessonId: string) {
  return useQuery({
    queryKey: currentSlideKey(courseId, lessonId),
    queryFn: () =>
      apiFetch<{ deck: SlideDeckVersion | null }>(`/api/courses/${courseId}/lessons/${lessonId}/slides/current`),
  });
}

function useInvalidateSlides(courseId: string, lessonId: string) {
  const queryClient = useQueryClient();
  return () => {
    queryClient.invalidateQueries({ queryKey: slideVersionsKey(courseId, lessonId) });
    queryClient.invalidateQueries({ queryKey: currentSlideKey(courseId, lessonId) });
  };
}

/**
 * PATCH .../slides/current always forks a NEW SlideDeckVersion rather than
 * mutating one in place (see slide.ts's editSlideDeckInputSchema doc
 * comment), so this invalidates the same query keys a newly-generated
 * version would.
 */
export function useEditSlideDeck(courseId: string, lessonId: string) {
  const invalidate = useInvalidateSlides(courseId, lessonId);
  return useMutation({
    mutationFn: (input: EditSlideDeckInput) =>
      apiFetch<{ version: SlideDeckVersion }>(`/api/courses/${courseId}/lessons/${lessonId}/slides/current`, {
        method: "PATCH",
        body: JSON.stringify(input),
      }),
    onSuccess: invalidate,
  });
}

export function useApproveSlideDeckVersion(courseId: string, lessonId: string) {
  const invalidate = useInvalidateSlides(courseId, lessonId);
  return useMutation({
    mutationFn: (versionId: string) =>
      apiFetch<{ version: SlideDeckVersion }>(
        `/api/courses/${courseId}/lessons/${lessonId}/slides/${versionId}/approve`,
        { method: "POST" },
      ),
    onSuccess: invalidate,
  });
}

export function useRestoreSlideDeckVersion(courseId: string, lessonId: string) {
  const invalidate = useInvalidateSlides(courseId, lessonId);
  return useMutation({
    mutationFn: (versionId: string) =>
      apiFetch<{ version: SlideDeckVersion }>(
        `/api/courses/${courseId}/lessons/${lessonId}/slides/${versionId}/restore`,
        { method: "POST" },
      ),
    onSuccess: invalidate,
  });
}

/**
 * Rendering is a deterministic, non-AI transformation (not a generation
 * job) - see slides.routes.ts's comment on why render is a plain POST
 * rather than going through the quote/job pipeline. Both variants
 * invalidate the relevant slide query key so the refreshed `pptxFile`
 * metadata (new artifactId/renderedAt) is picked up.
 */
export function useRenderSlideDeckVersion(courseId: string, lessonId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (versionId: string) =>
      apiFetch<{ version: SlideDeckVersion }>(
        `/api/courses/${courseId}/lessons/${lessonId}/slides/${versionId}/render`,
        { method: "POST" },
      ),
    onSuccess: (_data, versionId) => {
      queryClient.invalidateQueries({ queryKey: slideVersionKey(courseId, lessonId, versionId) });
      queryClient.invalidateQueries({ queryKey: slideVersionsKey(courseId, lessonId) });
      queryClient.invalidateQueries({ queryKey: currentSlideKey(courseId, lessonId) });
    },
  });
}

export function useRenderCurrentSlideDeckVersion(courseId: string, lessonId: string) {
  const invalidate = useInvalidateSlides(courseId, lessonId);
  return useMutation({
    mutationFn: () =>
      apiFetch<{ version: SlideDeckVersion }>(
        `/api/courses/${courseId}/lessons/${lessonId}/slides/current/render`,
        { method: "POST" },
      ),
    onSuccess: invalidate,
  });
}

/**
 * Plain helper (not a hook) for a binary .pptx download - downloads are a
 * raw file stream, not JSON, so they must bypass apiFetch entirely and be
 * used directly as an <a href> / window.open() target rather than fetched
 * through TanStack Query. `versionIdOrCurrent` is either a real version id
 * or the literal string "current", matching the backend's two download
 * routes (slides.routes.ts's .../slides/current/download and
 * .../slides/:versionId/download).
 */
export function getSlideDeckDownloadUrl(
  courseId: string,
  lessonId: string,
  versionIdOrCurrent: string,
): string {
  return `${API_BASE_URL}/api/courses/${courseId}/lessons/${lessonId}/slides/${versionIdOrCurrent}/download`;
}
