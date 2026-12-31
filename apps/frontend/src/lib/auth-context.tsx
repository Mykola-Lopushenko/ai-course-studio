import { createContext, useContext, useEffect, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { AuthResponse, PublicUser } from "@ai-course-builder/shared";
import { apiFetch, ApiError } from "./api-client";
import { endFinancialSession, endFinancialSessionIfAuthenticated } from "@/hooks/financialSync";

export const ME_QUERY_KEY = ["auth", "me"] as const;
const API_BASE_URL = import.meta.env.VITE_API_BASE_URL ?? "http://localhost:4000";

async function fetchMe(): Promise<PublicUser | null> {
  try {
    const data = await apiFetch<AuthResponse>("/api/identity/me");
    return data.user;
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) {
      return null;
    }
    throw err;
  }
}

interface AuthContextValue {
  user: PublicUser | null | undefined;
  isLoading: boolean;
  /**
   * True when the most recent identity read failed with anything other than
   * a 401 (a 401 resolves to `user === null`, never an error). With cached
   * identity, `user` stays the cached value and `isError` only reports the
   * failed background refresh; without it, `user` is `undefined`.
   */
  isError: boolean;
  /** True while an identity read (initial, retry or background) is in flight. */
  isFetching: boolean;
  /** Explicit, user-triggered re-read of `/api/identity/me` (one attempt, no retry loop). */
  refetchUser: () => Promise<void>;
  /** Full-page navigation to the provider's OAuth start endpoint - never a
   * fetch(), since the flow needs a real top-level browser redirect. */
  signInWithProvider: (provider: string, params?: Record<string, string>) => void;
  logout: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();

  const meQuery = useQuery({
    queryKey: ME_QUERY_KEY,
    queryFn: fetchMe,
    staleTime: 60_000,
    retry: false,
  });

  // UX-3B.2-D: a CONFIRMED loss of authentication (the identity query answered "not signed in": `null`, as opposed to `undefined` while
  // loading or after a failed refetch) ends the financial session, whichever path led there. A successful logout already ended it below;
  // this is then a no-op. The session is deliberately NOT tied to the AppShell's mount lifetime.
  const confirmedSignedOut = meQuery.data === null;
  useEffect(() => {
    if (confirmedSignedOut) endFinancialSessionIfAuthenticated(queryClient);
  }, [confirmedSignedOut, queryClient]);

  const logoutMutation = useMutation({
    mutationFn: () => apiFetch<void>("/api/identity/logout", { method: "POST" }),
    onSuccess: () => {
      // UX-3B.2-B/D: end the financial session FIRST (known-job registry, deduplication keys, reconciliation ledgers, pending passes), so
      // nothing created for this user can register a job or refresh balances after the cache below is cleared. Only a SUCCESSFUL
      // logout gets here: a failed one leaves the session, the registry and every observation untouched.
      endFinancialSession(queryClient);
      queryClient.setQueryData(ME_QUERY_KEY, null);
      queryClient.clear();
    },
  });

  const value: AuthContextValue = {
    user: meQuery.data,
    isLoading: meQuery.isLoading,
    isError: meQuery.isError,
    isFetching: meQuery.isFetching,
    refetchUser: async () => {
      await meQuery.refetch();
    },
    signInWithProvider: (provider, params) => {
      const url = new URL(`/api/identity/oauth/${provider}/start`, API_BASE_URL);
      for (const [key, val] of Object.entries(params ?? {})) {
        url.searchParams.set(key, val);
      }
      window.location.href = url.toString();
    },
    logout: async () => {
      await logoutMutation.mutateAsync();
    },
  };

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error("useAuth must be used within an AuthProvider");
  }
  return ctx;
}
