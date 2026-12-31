import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type {
  CourseDetail,
  CourseSummary,
  ListCoursesQuery,
  CreateCourseQuickInput,
  UpdateCourseIntakeInput,
  CompleteCourseIntakeInput,
  CompletedIntakeRequest,
  CompletedIntakeResponse,
} from "@ai-course-builder/shared";
import { apiFetch } from "@/lib/api-client";
import { canonicalBriefKey } from "@/hooks/useCanonicalBrief";

const COURSES_KEY = ["courses"] as const;
export const courseKey = (id: string) => ["courses", id] as const;

function toQueryString(query: ListCoursesQuery): string {
  const params = new URLSearchParams();
  if (query.status) params.set("status", query.status);
  if (query.search) params.set("search", query.search);
  if (query.sort) params.set("sort", query.sort);
  if (query.order) params.set("order", query.order);
  const qs = params.toString();
  return qs ? `?${qs}` : "";
}

export function useCourseList(query: ListCoursesQuery = {}) {
  return useQuery({
    queryKey: [...COURSES_KEY, query],
    queryFn: () => apiFetch<{ courses: CourseSummary[] }>(`/api/courses${toQueryString(query)}`),
  });
}

export function useCourse(id: string | undefined) {
  return useQuery({
    queryKey: courseKey(id ?? ""),
    queryFn: () => apiFetch<{ course: CourseDetail }>(`/api/courses/${id}`),
    enabled: Boolean(id),
  });
}

export function useCreateQuickCourse() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateCourseQuickInput) =>
      apiFetch<{ course: CourseDetail }>("/api/courses", {
        method: "POST",
        body: JSON.stringify(input),
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: COURSES_KEY });
    },
  });
}

export function useUpdateCourseIntake(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: UpdateCourseIntakeInput) =>
      apiFetch<{ course: CourseDetail }>(`/api/courses/${id}/intake`, {
        method: "PATCH",
        body: JSON.stringify(input),
      }),
    onSuccess: (data) => {
      queryClient.setQueryData(courseKey(id), data);
      queryClient.invalidateQueries({ queryKey: COURSES_KEY });
    },
  });
}

export function useCompleteCourseIntake(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: CompleteCourseIntakeInput) =>
      apiFetch<{ course: CourseDetail }>(`/api/courses/${id}/intake/complete`, {
        method: "POST",
        body: JSON.stringify(input),
      }),
    onSuccess: (data) => {
      queryClient.setQueryData(courseKey(id), data);
      queryClient.invalidateQueries({ queryKey: COURSES_KEY });
    },
  });
}

/**
 * UX-3C.5A.5B. The completed-intake save: ONE revision-checked `PUT /api/courses/:id/intake/completed` (never the legacy
 * PATCH / complete endpoints, never retried automatically). The authoritative response replaces the cached detail, keeping any
 * field the response does not carry; the course list and the canonical-brief query are then refetched. Nothing is marked stale
 * here: Brief / Research / Outline freshness stays whatever the backend reports.
 */
export function useSaveCompletedIntake(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    retry: false,
    mutationFn: (input: CompletedIntakeRequest) =>
      apiFetch<CompletedIntakeResponse>(`/api/courses/${id}/intake/completed`, {
        method: "PUT",
        body: JSON.stringify(input),
      }),
    onSuccess: async (data) => {
      // A detail read already in flight was started before this save and would land AFTER the authoritative write below,
      // restoring the old revision (an unobserved query is not refetched, so nothing else would cancel it).
      await queryClient.cancelQueries({ queryKey: courseKey(id) });
      queryClient.setQueryData<{ course: CourseDetail }>(courseKey(id), (previous) => ({
        course: { ...previous?.course, ...data.course, intake: data.intake },
      }));
      queryClient.invalidateQueries({ queryKey: COURSES_KEY });
      queryClient.invalidateQueries({ queryKey: canonicalBriefKey(id) });
    },
  });
}

function useCourseAction(id: string, action: "archive" | "restore") {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () =>
      apiFetch<{ course: CourseSummary }>(`/api/courses/${id}/${action}`, { method: "POST" }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: COURSES_KEY });
      queryClient.invalidateQueries({ queryKey: courseKey(id) });
    },
  });
}

export const useArchiveCourse = (id: string) => useCourseAction(id, "archive");
export const useRestoreCourse = (id: string) => useCourseAction(id, "restore");

export function useDeleteCourse(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => apiFetch<void>(`/api/courses/${id}`, { method: "DELETE" }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: COURSES_KEY });
    },
  });
}
