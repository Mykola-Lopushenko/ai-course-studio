import { useQuery } from "@tanstack/react-query";
import type { HealthResponse } from "@ai-course-builder/shared";
import { apiFetch } from "@/lib/api-client";

/**
 * Real HTTP call to the Express backend's GET /api/health, typed against
 * the shared Zod schema so a shape mismatch is a compile error, not a
 * runtime surprise. This is the proof that frontend <-> backend wiring
 * actually works, not a hardcoded mock.
 */
export function useHealth() {
  return useQuery({
    queryKey: ["health"],
    queryFn: () => apiFetch<HealthResponse>("/api/health"),
  });
}
