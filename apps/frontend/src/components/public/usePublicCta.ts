import { useMemo } from "react";
import type { PublicUser } from "@ai-course-builder/shared";
import { useAuth } from "@/lib/auth-context";

/**
 * Authentication-aware public call to action (UX-2G, D6). It only READS the
 * existing AuthContext - it never issues its own identity request, never
 * redirects, and never starts a sign-in.
 *
 * AuthContext semantics (see `lib/auth-context.tsx`): `user` is a PublicUser
 * once the session is confirmed (and stays the cached user if a later
 * background refresh fails), `null` only for a confirmed 401, and `undefined`
 * while the identity is unresolved - which covers both loading and a failed
 * first read. Unresolved is therefore never treated as signed out.
 */
export type PublicCtaState = "authenticated" | "unauthenticated" | "unknown";

export interface PublicCta {
  state: PublicCtaState;
  /** Label of the single primary call to action. */
  label: string;
  to: string;
  /** A quieter "Sign in" link, only when the visitor is confirmed signed out. */
  secondary: { label: string; to: string } | null;
}

export function resolvePublicCta(user: PublicUser | null | undefined): PublicCta {
  if (user) return { state: "authenticated", label: "Open workspace", to: "/app", secondary: null };
  if (user === null) {
    return { state: "unauthenticated", label: "Start creating", to: "/sign-in", secondary: { label: "Sign in", to: "/sign-in" } };
  }
  // Loading or a failed first session read: neutral, and /sign-in resolves the real state.
  return { state: "unknown", label: "Continue", to: "/sign-in", secondary: null };
}

export function usePublicCta(): PublicCta {
  const { user } = useAuth();
  return useMemo(() => resolvePublicCta(user), [user]);
}
