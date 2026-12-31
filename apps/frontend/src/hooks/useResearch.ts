import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { Claim, ResearchRun } from "@ai-course-builder/shared";
import { apiFetch } from "@/lib/api-client";

export const researchRunsKey = (courseId: string) => ["research-runs", courseId] as const;
export const researchRunKey = (courseId: string, runId: string) => ["research-run", courseId, runId] as const;

export function useResearchRuns(courseId: string) {
  return useQuery({
    queryKey: researchRunsKey(courseId),
    queryFn: () => apiFetch<{ runs: ResearchRun[] }>(`/api/courses/${courseId}/research-runs`),
  });
}

export function useResearchRun(courseId: string, runId: string | undefined) {
  return useQuery({
    queryKey: researchRunKey(courseId, runId ?? ""),
    queryFn: () => apiFetch<{ run: ResearchRun }>(`/api/courses/${courseId}/research-runs/${runId}`),
    enabled: Boolean(runId),
  });
}

export function useDecideClaim(courseId: string, runId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ claimId, reviewStatus }: { claimId: string; reviewStatus: "adopted" | "ignored" }) =>
      apiFetch<{ claim: Claim }>(`/api/courses/${courseId}/research-runs/${runId}/claims/${claimId}`, {
        method: "PATCH",
        body: JSON.stringify({ reviewStatus }),
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: researchRunKey(courseId, runId) });
      queryClient.invalidateQueries({ queryKey: researchRunsKey(courseId) });
    },
  });
}

/**
 * Adoption creates a NEW CanonicalBriefVersion (see research.service.ts's
 * adoptClaims), so this also invalidates the canonical-brief query - the
 * canonical brief panel needs to pick up the freshly-created version without
 * a manual refresh.
 */
export function useAdoptClaims(courseId: string, runId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (claimIds: string[]) =>
      apiFetch<{ run: ResearchRun }>(`/api/courses/${courseId}/research-runs/${runId}/adopt`, {
        method: "POST",
        body: JSON.stringify({ claimIds }),
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: researchRunKey(courseId, runId) });
      queryClient.invalidateQueries({ queryKey: researchRunsKey(courseId) });
      queryClient.invalidateQueries({ queryKey: ["canonical-brief", courseId] });
    },
  });
}
