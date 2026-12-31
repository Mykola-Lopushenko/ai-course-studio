import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { GenerationJob, SlidePlanReviewDecisionSubmission } from "@ai-course-builder/shared";
import { API_BASE_URL, ApiError, apiFetch } from "@/lib/api-client";
import type {
  ApprovedSlidePlanResult,
  CreatedSlidePlanResult,
  RenderedSlidePlanResult,
  SlidePlanDetail,
  SlidePlanList,
  SlidePlanRenderPreview,
  SlidePlanRenderStatus,
  SubmittedSlidePlanDecision,
} from "@/lib/slide-plans";

/**
 * Slide Plan v2 (development preview) data hooks. Same conventions as useSlides.ts: every call goes through
 * apiFetch (session cookie + double-submit CSRF header), and mutations invalidate the affected query keys.
 *
 * Decisions and approval invalidate on SUCCESS AND ON ERROR: a 409 means the server's view differs from ours, so the
 * plan is re-read rather than assumed.
 */
export const slidePlansKey = (courseId: string, lessonId: string) =>
  ["slide-plans", courseId, lessonId] as const;
export const slidePlanKey = (courseId: string, lessonId: string, planId: string) =>
  ["slide-plan", courseId, lessonId, planId] as const;

export const slidePlanRenderKey = (courseId: string, lessonId: string, planId: string) =>
  ["slide-plan-render", courseId, lessonId, planId] as const;

/** A4-M1-D2. Scoped to course AND lesson, so one lesson's active-job answer can never be read as another's. */
export const slidePlanActiveJobKey = (courseId: string, lessonId: string) =>
  ["slide-plan-active-job", courseId, lessonId] as const;

const base = (courseId: string, lessonId: string) =>
  `/api/courses/${courseId}/lessons/${lessonId}/slide-plans`;

export function useSlidePlans(courseId: string, lessonId: string) {
  return useQuery({
    queryKey: slidePlansKey(courseId, lessonId),
    queryFn: () => apiFetch<SlidePlanList>(base(courseId, lessonId)),
  });
}

export function useSlidePlan(courseId: string, lessonId: string, planId: string | undefined) {
  return useQuery({
    queryKey: slidePlanKey(courseId, lessonId, planId ?? ""),
    queryFn: () => apiFetch<SlidePlanDetail>(`${base(courseId, lessonId)}/${planId}`),
    enabled: Boolean(planId),
  });
}

/**
 * A4-M1-D2. The lesson's currently active `slide_plan` generation job (`{ job }`, `job` null when none), read from the server so a reload or a
 * return to the lesson can find the job it started. The backend is the source of truth; nothing here is stored. Read-only: it creates,
 * cancels and charges nothing. Only an unusual active status (cancel_requested / paused_for_credits, which the current backend does not
 * normally produce) is re-read on a slow interval, because those are not polled by the job-status hook.
 */
export function useActiveSlidePlanJob(courseId: string, lessonId: string) {
  return useQuery({
    queryKey: slidePlanActiveJobKey(courseId, lessonId),
    queryFn: () => apiFetch<{ job: GenerationJob | null }>(`${base(courseId, lessonId)}/active-job`),
    refetchInterval: (query) => {
      const status = query.state.data?.job?.status;
      return status === "cancel_requested" || status === "paused_for_credits" ? 3000 : false;
    },
  });
}

function useRefreshSlidePlans(courseId: string, lessonId: string) {
  const queryClient = useQueryClient();
  return (planId?: string) => {
    void queryClient.invalidateQueries({ queryKey: slidePlansKey(courseId, lessonId) });
    if (planId) {
      void queryClient.invalidateQueries({ queryKey: slidePlanKey(courseId, lessonId, planId) });
      void queryClient.invalidateQueries({
        queryKey: slidePlanRenderKey(courseId, lessonId, planId),
      });
    }
  };
}

/** DEV ONLY. Sends an empty body: the backend builds the plan from the approved script and accepts no client input. */
export function useCreateDevSlidePlan(courseId: string, lessonId: string) {
  const refresh = useRefreshSlidePlans(courseId, lessonId);
  return useMutation({
    mutationFn: () =>
      apiFetch<CreatedSlidePlanResult>(base(courseId, lessonId), {
        method: "POST",
        body: JSON.stringify({}),
      }),
    onSuccess: () => refresh(),
  });
}

export function useSubmitSlidePlanDecision(courseId: string, lessonId: string) {
  const refresh = useRefreshSlidePlans(courseId, lessonId);
  return useMutation({
    mutationFn: ({ planId, ...body }: SlidePlanReviewDecisionSubmission & { planId: string }) =>
      apiFetch<SubmittedSlidePlanDecision>(`${base(courseId, lessonId)}/${planId}/decisions`, {
        method: "POST",
        body: JSON.stringify(body),
      }),
    onSettled: (_data, _error, variables) => refresh(variables.planId),
  });
}

export function useApproveSlidePlan(courseId: string, lessonId: string) {
  const refresh = useRefreshSlidePlans(courseId, lessonId);
  return useMutation({
    mutationFn: (planId: string) =>
      apiFetch<ApprovedSlidePlanResult>(`${base(courseId, lessonId)}/${planId}/approve`, {
        method: "POST",
        body: JSON.stringify({}),
      }),
    onSettled: (_data, _error, planId) => refresh(planId),
  });
}

// ---------------------------------------------------------------------------------------------------------------
// A4-R2: rendered presentation. The server decides what is current, renderable and available; the client shows it.
// ---------------------------------------------------------------------------------------------------------------

export function useSlidePlanRenderStatus(courseId: string, lessonId: string, planId: string) {
  return useQuery({
    queryKey: slidePlanRenderKey(courseId, lessonId, planId),
    queryFn: () => apiFetch<SlidePlanRenderStatus>(`${base(courseId, lessonId)}/${planId}/render`),
  });
}

/** Sends an empty body: the server renders the stored approved plan and accepts no client input. Idempotent. */
export function useRenderSlidePlan(courseId: string, lessonId: string, planId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () =>
      apiFetch<RenderedSlidePlanResult>(`${base(courseId, lessonId)}/${planId}/render`, {
        method: "POST",
        body: JSON.stringify({}),
      }),
    // A 409 means the server's view differs from ours: re-read it rather than assume.
    onSettled: () => {
      void queryClient.invalidateQueries({
        queryKey: slidePlanRenderKey(courseId, lessonId, planId),
      });
      void queryClient.invalidateQueries({ queryKey: slidePlanKey(courseId, lessonId, planId) });
    },
  });
}

/** Slide list for a render's preview. The server generates the images from the saved PPTX on first use (can take a while). */
export function useSlidePlanRenderPreview(
  courseId: string,
  lessonId: string,
  planId: string,
  renderId: string | undefined,
) {
  return useQuery({
    queryKey: ["slide-plan-render-preview", courseId, lessonId, planId, renderId ?? ""],
    queryFn: () =>
      apiFetch<SlidePlanRenderPreview>(
        `${base(courseId, lessonId)}/${planId}/renders/${renderId}/preview`,
      ),
    enabled: Boolean(renderId),
    retry: false,
    staleTime: Infinity,
  });
}

/**
 * Image URL for one slide. A plain <img src>: the browser sends the session cookie, the response is an authenticated PNG,
 * and there is no blob or object URL to clean up. The index is a number built by us, never user text.
 */
export function slidePlanPreviewImageUrl(
  courseId: string,
  lessonId: string,
  planId: string,
  renderId: string,
  index: number,
): string {
  return `${API_BASE_URL}${base(courseId, lessonId)}/${planId}/renders/${renderId}/preview/slides/${index}`;
}

/**
 * Downloads the saved PPTX. Fetched with the session cookie (so a failure is reported in the UI instead of navigating to
 * an error page), saved through a temporary object URL that is revoked right after the click.
 */
export function useDownloadSlidePlanRender(courseId: string, lessonId: string, planId: string) {
  return useMutation({
    mutationFn: async (renderId: string) => {
      const path = `${base(courseId, lessonId)}/${planId}/renders/${renderId}/download`;
      const res = await fetch(`${API_BASE_URL}${path}`, { credentials: "include" });
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        throw new ApiError(res.status, body?.error?.message ?? `Request to ${path} failed`);
      }
      const disposition = res.headers.get("Content-Disposition") ?? "";
      const name = /filename="([^"\\/]+)"/.exec(disposition)?.[1] ?? "presentation.pptx";
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      try {
        const a = document.createElement("a");
        a.href = url;
        a.download = name;
        a.rel = "noopener";
        document.body.appendChild(a);
        a.click();
        a.remove();
      } finally {
        // Revoked asynchronously so the browser has started the save before the URL disappears.
        setTimeout(() => URL.revokeObjectURL(url), 10_000);
      }
      return { fileName: name, size: blob.size };
    },
  });
}
