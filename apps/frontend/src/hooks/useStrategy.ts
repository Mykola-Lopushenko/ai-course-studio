import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { StrategyOption, StrategyVersion } from "@ai-course-builder/shared";
import { apiFetch } from "@/lib/api-client";

export const strategyVersionsKey = (courseId: string) => ["strategy-versions", courseId] as const;
export const strategyVersionKey = (courseId: string, versionId: string) =>
  ["strategy-version", courseId, versionId] as const;

export function useStrategyVersions(courseId: string) {
  return useQuery({
    queryKey: strategyVersionsKey(courseId),
    queryFn: () => apiFetch<{ versions: StrategyVersion[] }>(`/api/courses/${courseId}/strategy-versions`),
  });
}

export function useStrategyVersion(courseId: string, versionId: string | undefined) {
  return useQuery({
    queryKey: strategyVersionKey(courseId, versionId ?? ""),
    queryFn: () => apiFetch<{ version: StrategyVersion }>(`/api/courses/${courseId}/strategy-versions/${versionId}`),
    enabled: Boolean(versionId),
  });
}

function useInvalidateStrategy(courseId: string, versionId: string) {
  const queryClient = useQueryClient();
  return () => {
    queryClient.invalidateQueries({ queryKey: strategyVersionKey(courseId, versionId) });
    queryClient.invalidateQueries({ queryKey: strategyVersionsKey(courseId) });
  };
}

export function useEditStrategyOption(courseId: string, versionId: string) {
  const invalidate = useInvalidateStrategy(courseId, versionId);
  return useMutation({
    mutationFn: ({ optionId, editedContentJson }: { optionId: string; editedContentJson: Record<string, unknown> }) =>
      apiFetch<{ option: StrategyOption }>(
        `/api/courses/${courseId}/strategy-versions/${versionId}/options/${optionId}`,
        { method: "PATCH", body: JSON.stringify({ editedContentJson }) },
      ),
    onSuccess: invalidate,
  });
}

export function useSelectStrategyOption(courseId: string, versionId: string) {
  const invalidate = useInvalidateStrategy(courseId, versionId);
  return useMutation({
    mutationFn: (optionId: string) =>
      apiFetch<{ version: StrategyVersion }>(`/api/courses/${courseId}/strategy-versions/${versionId}/select`, {
        method: "POST",
        body: JSON.stringify({ optionId }),
      }),
    onSuccess: invalidate,
  });
}

export function useApproveStrategyVersion(courseId: string, versionId: string) {
  const invalidate = useInvalidateStrategy(courseId, versionId);
  return useMutation({
    mutationFn: () =>
      apiFetch<{ version: StrategyVersion }>(`/api/courses/${courseId}/strategy-versions/${versionId}/approve`, {
        method: "POST",
      }),
    onSuccess: invalidate,
  });
}

/**
 * Explicit STALE -> WAIVED transition: used when an approved strategy has
 * been marked STALE by an upstream canonical-brief change, and the user
 * decides to proceed with it anyway rather than regenerating strategy.
 */
export function useWaiveStrategyVersion(courseId: string, versionId: string) {
  const invalidate = useInvalidateStrategy(courseId, versionId);
  return useMutation({
    mutationFn: () =>
      apiFetch<{ version: StrategyVersion }>(`/api/courses/${courseId}/strategy-versions/${versionId}/waive`, {
        method: "POST",
      }),
    onSuccess: invalidate,
  });
}
