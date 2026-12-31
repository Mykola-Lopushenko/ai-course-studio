import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { AudioVersion, VoiceCapability } from "@ai-course-builder/shared";
import { apiFetch, API_BASE_URL } from "@/lib/api-client";

export const audioVersionsKey = (courseId: string, lessonId: string) =>
  ["audio-versions", courseId, lessonId] as const;
export const audioVersionKey = (courseId: string, lessonId: string, versionId: string) =>
  ["audio-version", courseId, lessonId, versionId] as const;
export const currentAudioKey = (courseId: string, lessonId: string) =>
  ["audio-version-current", courseId, lessonId] as const;
export const voiceCapabilityKey = ["voice-capability"] as const;

/**
 * Task 14 Decision 2/frontend requirement: the provider-neutral capability
 * surface (which voices/controls the currently-configured TTS provider
 * actually supports) - never hardcoded in this frontend. Not course/lesson
 * scoped (see voice.controller.ts's capabilityHandler), so this is a
 * single shared query across the whole app.
 */
export function useVoiceCapability() {
  return useQuery({
    queryKey: voiceCapabilityKey,
    queryFn: () => apiFetch<{ capability: VoiceCapability }>("/api/voice/capabilities"),
    staleTime: 5 * 60 * 1000,
  });
}

export function useAudioVersions(courseId: string, lessonId: string) {
  return useQuery({
    queryKey: audioVersionsKey(courseId, lessonId),
    queryFn: () =>
      apiFetch<{ versions: AudioVersion[]; approvedVersionId: string | null }>(
        `/api/courses/${courseId}/lessons/${lessonId}/audio`,
      ),
  });
}

/** Mirrors useSlides.ts's useCurrentSlideDeck naming convention, one stage further down the pipeline. */
export function useCurrentAudioVersion(courseId: string, lessonId: string) {
  return useQuery({
    queryKey: currentAudioKey(courseId, lessonId),
    queryFn: () =>
      apiFetch<{ version: AudioVersion | null }>(`/api/courses/${courseId}/lessons/${lessonId}/audio/current`),
  });
}

function useInvalidateAudio(courseId: string, lessonId: string) {
  const queryClient = useQueryClient();
  return () => {
    queryClient.invalidateQueries({ queryKey: audioVersionsKey(courseId, lessonId) });
    queryClient.invalidateQueries({ queryKey: currentAudioKey(courseId, lessonId) });
  };
}

/**
 * Decision 6: approval is optional, never a generation-readiness gate -
 * this mutation exists purely so the UI can record a reviewer's acceptance,
 * mirroring useSlides.ts's useApproveSlideDeckVersion exactly.
 */
export function useApproveAudioVersion(courseId: string, lessonId: string) {
  const invalidate = useInvalidateAudio(courseId, lessonId);
  return useMutation({
    mutationFn: (versionId: string) =>
      apiFetch<{ version: AudioVersion }>(`/api/courses/${courseId}/lessons/${lessonId}/audio/${versionId}/approve`, {
        method: "POST",
      }),
    onSuccess: invalidate,
  });
}

/**
 * Plain helper (not a hook) for both the audio <audio> player `src` and
 * the download link - mirrors useSlides.ts's getSlideDeckDownloadUrl
 * exactly. `versionIdOrCurrent` is either a real version id or the literal
 * string "current".
 */
export function getAudioDownloadUrl(courseId: string, lessonId: string, versionIdOrCurrent: string): string {
  return `${API_BASE_URL}/api/courses/${courseId}/lessons/${lessonId}/audio/${versionIdOrCurrent}/download`;
}

/**
 * Task 14E (free voice preview): a single, provider-agnostic URL shape
 * for ANY voice's preview, regardless of whether the backend serves it as
 * a redirect to a provider-supplied sample or streams a local mock fixture
 * - the frontend never needs to know or branch on which. Not scoped to a
 * course/lesson (a voice belongs to the provider's catalog, not to one
 * lesson) - mirrors getAudioDownloadUrl's plain-helper convention exactly.
 */
export function getVoicePreviewUrl(voiceId: string): string {
  return `${API_BASE_URL}/api/voice/voices/${encodeURIComponent(voiceId)}/preview`;
}
