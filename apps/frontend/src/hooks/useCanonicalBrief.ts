import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type {
  AnswerClarificationQuestionInput,
  CanonicalBriefVersion,
  CanonicalBriefVersionsResponse,
  ResolveOutcomesConflictRequest,
  SaveLearningOutcomesOutcome,
  ClarificationQuestion,
  DecideRecommendationInput,
  RecommendationDecision,
  HideCanonicalBriefFromHistoryResponse,
} from "@ai-course-builder/shared";
import { ApiError, apiFetch } from "@/lib/api-client";
import { researchRunsKey } from "@/hooks/useResearch";
import { strategyVersionsKey } from "@/hooks/useStrategy";

export const canonicalBriefKey = (courseId: string) => ["canonical-brief", courseId] as const;

export function useCurrentCanonicalBrief(courseId: string) {
  return useQuery({
    queryKey: canonicalBriefKey(courseId),
    queryFn: () =>
      apiFetch<{ canonicalBrief: CanonicalBriefVersion | null }>(`/api/courses/${courseId}/canonical-brief/current`),
  });
}

export const briefVersionsKey = (courseId: string) => ["canonical-brief", courseId, "versions"] as const;
export const briefVersionDetailKey = (courseId: string, versionId: string) => ["canonical-brief", courseId, "version", versionId] as const;

/**
 * UX-3C.5C/5D (D2). Compact, read-only history: which version is the CURRENT CONFIRMED one, which is the ACTIVE DRAFT, and which are history. The current-brief query keeps
 * returning the latest version; this one tells the UI which version is authoritative. A failure here never blocks the Brief (callers fall back to the latest version).
 */
export function useBriefVersions(courseId: string) {
  return useQuery({
    queryKey: briefVersionsKey(courseId),
    queryFn: () => apiFetch<{ history: CanonicalBriefVersionsResponse }>(`/api/courses/${courseId}/canonical-brief/versions`),
    // R5.FIX5.B. The history (and the display numbers in it) can change from ANOTHER tab (a version removed from history). The app-wide default is "never refetch on focus", so this one
    // query opts back in: coming back to the tab refreshes it once. No polling and no interval; a refetch that starts before a newer invalidation is cancelled by that invalidation, so an
    // older response can never replace a newer one.
    refetchOnWindowFocus: true,
  });
}

/**
 * R5.FIX5.B. Remove a superseded / discarded version from the visible history. The target is the IMMUTABLE version id. The hook deliberately has NO onSuccess: the caller first leaves
 * the removed version (so no detail request is ever made for it) and only then refreshes the history, in that order (see `handleRemoveFromHistory` in the Brief panel). The current brief is
 * never invalidated: nothing about its content or revision changed, so no revision conflict can be implied.
 */
export function useHideBriefVersionFromHistory(courseId: string) {
  return useMutation({
    // `signal` only STOPS THE CLIENT'S WAIT (see removalOutcome.runWithWaitLimit); aborting a fetch never cancels the server-side operation.
    mutationFn: ({ versionId, signal }: { versionId: string; signal?: AbortSignal }) =>
      apiFetch<HideCanonicalBriefFromHistoryResponse>(`/api/courses/${courseId}/canonical-brief/${versionId}/hide-from-history`, { method: "POST", body: JSON.stringify({}), signal }),
  });
}

export function useBriefVersionDetail(courseId: string, versionId: string | null) {
  return useQuery({
    queryKey: briefVersionDetailKey(courseId, versionId ?? ""),
    enabled: versionId !== null,
    // R5.FIX5.B. "Removed from history" is a definite answer, not a transient failure: it is not retried (the panel acts on it at once).
    retry: (failureCount, error) => !(error instanceof ApiError && error.code === "CANONICAL_VERSION_REMOVED_FROM_HISTORY") && failureCount < 1,
    queryFn: () => apiFetch<{ canonicalBrief: CanonicalBriefVersion }>(`/api/courses/${courseId}/canonical-brief/versions/${versionId}`),
  });
}

/** Every draft-lifecycle write refreshes the current brief AND the history (and nothing downstream: none of them cascades). */
function useInvalidateBriefDrafts(courseId: string) {
  const queryClient = useQueryClient();
  return () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: canonicalBriefKey(courseId) }), // prefix: current, freshness, versions, detail
    ]);
}

export function useSaveLearningOutcomes(courseId: string) {
  const invalidate = useInvalidateBriefDrafts(courseId);
  return useMutation({
    mutationFn: (input: { baseVersionId: string; expectedRevision: number; outcomes: string[] }) =>
      apiFetch<{ outcome: SaveLearningOutcomesOutcome; canonicalBrief: CanonicalBriefVersion }>(`/api/courses/${courseId}/canonical-brief/outcomes`, {
        method: "PUT",
        body: JSON.stringify(input),
      }),
    onSuccess: invalidate,
  });
}

export function useDiscardCanonicalDraft(courseId: string) {
  const invalidate = useInvalidateBriefDrafts(courseId);
  return useMutation({
    mutationFn: (input: { versionId: string; expectedRevision: number }) =>
      apiFetch<{ outcome: "discarded" | "replayed"; canonicalBrief: CanonicalBriefVersion }>(`/api/courses/${courseId}/canonical-brief/${input.versionId}/discard`, {
        method: "POST",
        body: JSON.stringify({ expectedRevision: input.expectedRevision }),
      }),
    onSuccess: invalidate,
  });
}

export function useResolveOutcomesConflict(courseId: string) {
  const invalidate = useInvalidateBriefDrafts(courseId);
  return useMutation({
    mutationFn: (input: { versionId: string } & ResolveOutcomesConflictRequest) => {
      const { versionId, ...body } = input;
      return apiFetch<{ outcome: "resolved" | "replayed"; canonicalBrief: CanonicalBriefVersion }>(
        `/api/courses/${courseId}/canonical-brief/${versionId}/outcomes-conflict/resolution`,
        { method: "POST", body: JSON.stringify(body) },
      );
    },
    onSuccess: invalidate,
  });
}

/**
 * FIX2 (item 1). The revision is NEVER read from the cache here: the CALLER passes the revision of the state the user actually saw and acted on (the panel's acknowledged, rendered
 * revision). A background refetch can therefore never re-base a stale local action. The server requires it and compares it under the Course lock.
 */
type WithoutRevision<T> = T extends unknown ? Omit<T, "expectedRevision"> : never;

export function useDecideRecommendation(courseId: string, versionId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ decisionId, input, expectedRevision }: { decisionId: string; input: WithoutRevision<DecideRecommendationInput>; expectedRevision: number }) =>
      apiFetch<{ decision: RecommendationDecision }>(
        `/api/courses/${courseId}/canonical-brief/${versionId}/recommendations/${decisionId}`,
        { method: "PATCH", body: JSON.stringify({ ...input, expectedRevision }) },
      ),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: canonicalBriefKey(courseId) }),
  });
}

export function useAnswerClarificationQuestion(courseId: string, versionId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      questionId,
      input,
      expectedRevision,
    }: {
      questionId: string;
      input: WithoutRevision<AnswerClarificationQuestionInput>;
      expectedRevision: number;
    }) =>
      apiFetch<{ question: ClarificationQuestion }>(
        `/api/courses/${courseId}/canonical-brief/${versionId}/questions/${questionId}`,
        { method: "PATCH", body: JSON.stringify({ ...input, expectedRevision }) },
      ),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: canonicalBriefKey(courseId) }),
  });
}

/**
 * Confirming a canonical brief version cascades staleness onto any
 * ResearchRun/StrategyVersion that referenced a now-superseded version (see
 * canonicalBrief.service.ts's applyCanonicalBriefSupersessionCascade), so
 * this invalidates those queries too - not just this course's own brief -
 * to keep the Research/Strategy panels' STALE badges in sync without a
 * page refresh.
 */
export function useConfirmCanonicalBrief(courseId: string, versionId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ expectedRevision }: { expectedRevision: number }) =>
      apiFetch<{ canonicalBrief: CanonicalBriefVersion }>(
        `/api/courses/${courseId}/canonical-brief/${versionId}/confirm`,
        // F1: the revision the reviewer saw is REQUIRED; another tab's change to this draft refuses the confirmation instead of confirming unseen content.
        { method: "POST", body: JSON.stringify({ expectedRevision }) },
      ),
    onSuccess: () => {
      // Research and Strategy only need to be marked stale; they are not awaited.
      void queryClient.invalidateQueries({ queryKey: researchRunsKey(courseId) });
      void queryClient.invalidateQueries({ queryKey: strategyVersionsKey(courseId) });
      // The Brief refetch IS awaited (TanStack awaits a promise returned from onSuccess before mutateAsync resolves, and a failed refetch
      // does not reject it), so the caller can tell "confirmed and refreshed" from "confirmed, refresh still pending/failed".
      return queryClient.invalidateQueries({ queryKey: canonicalBriefKey(courseId) });
    },
  });
}
