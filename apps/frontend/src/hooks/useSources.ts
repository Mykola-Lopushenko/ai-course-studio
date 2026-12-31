import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { AddSourceLinkInput, AddSourceNoteInput, SourceMaterial } from "@ai-course-builder/shared";
import { apiFetch } from "@/lib/api-client";

export const sourcesKey = (courseId: string) => ["sources", courseId] as const;

export function useSourceMaterials(courseId: string) {
  return useQuery({
    queryKey: sourcesKey(courseId),
    queryFn: () => apiFetch<{ sources: SourceMaterial[] }>(`/api/courses/${courseId}/sources`),
  });
}

export interface UploadSourceInput {
  fileName: string;
  mimeType: string;
  dataBase64: string;
}

export function useUploadSource(courseId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: UploadSourceInput) =>
      apiFetch<{ source: SourceMaterial }>(`/api/courses/${courseId}/sources/upload`, {
        method: "POST",
        body: JSON.stringify(input),
      }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: sourcesKey(courseId) }),
  });
}

export function useAddSourceLink(courseId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: AddSourceLinkInput) =>
      apiFetch<{ source: SourceMaterial }>(`/api/courses/${courseId}/sources/link`, {
        method: "POST",
        body: JSON.stringify(input),
      }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: sourcesKey(courseId) }),
  });
}

export function useAddSourceNote(courseId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: AddSourceNoteInput) =>
      apiFetch<{ source: SourceMaterial }>(`/api/courses/${courseId}/sources/note`, {
        method: "POST",
        body: JSON.stringify(input),
      }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: sourcesKey(courseId) }),
  });
}

export function useDeleteSource(courseId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (sourceId: string) => apiFetch<void>(`/api/courses/${courseId}/sources/${sourceId}`, { method: "DELETE" }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: sourcesKey(courseId) }),
  });
}

/** Reads a File as a base64 string (no data: URL prefix) for the upload transport. */
export function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = reader.result as string;
      resolve(result.slice(result.indexOf(",") + 1));
    };
    reader.onerror = () => reject(reader.error ?? new Error("Could not read file"));
    reader.readAsDataURL(file);
  });
}
