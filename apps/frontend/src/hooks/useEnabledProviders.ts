import { useQuery } from "@tanstack/react-query";
import type { ProvidersResponse } from "@ai-course-builder/shared";
import { apiFetch } from "@/lib/api-client";

/**
 * Single source of truth for which sign-in providers are active is the
 * backend (registry.ts) - it hard-gates the mock provider to non-production
 * NODE_ENV, so the frontend never needs its own copy of that rule. It just
 * asks and renders whatever comes back.
 */
export function useEnabledProviders() {
  return useQuery({
    queryKey: ["identity", "providers"],
    queryFn: () => apiFetch<ProvidersResponse>("/api/identity/providers"),
    staleTime: 5 * 60_000,
  });
}
