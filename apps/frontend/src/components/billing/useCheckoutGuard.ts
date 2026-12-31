import { useCallback, useEffect, useRef, useState } from "react";
import { useCreateCheckout } from "@/hooks/useBilling";

/**
 * - idle: no checkout in progress; purchase controls are available.
 * - pending: the checkout-session request is in flight.
 * - redirecting: the request succeeded and `useCreateCheckout` has started the
 *   browser navigation to the payment page. The guard stays held: the page is
 *   about to be replaced, and releasing it here would let a second click start
 *   a second session while the browser is still navigating.
 */
export type CheckoutPhase = "idle" | "pending" | "redirecting";

/**
 * Single-page, frontend-only interaction guard for starting a checkout.
 *
 * The decision is made on `phaseRef`, which is updated synchronously inside the
 * click handler, so two clicks delivered before React commits the `pending`
 * state (same package or different packages) still start at most one request.
 * `phase` mirrors the ref only to drive rendering.
 *
 * Scope: this protects one mounted Billing page. It is NOT server-side
 * idempotency and does not protect across tabs, reloads, route remounts or
 * separate clients.
 *
 * Lifecycle (`mutateAsync`, not per-call mutate callbacks): the returned
 * promise settles even if this component unmounts first, and the navigation
 * itself stays in `useCreateCheckout`'s hook-level `onSuccess`, unchanged.
 * Failure releases the guard so the user can retry with an explicit click;
 * nothing here retries automatically (the mutation's own `retry` default is 0).
 *
 * `pageshow` with `persisted === true` means the page was restored from the
 * back/forward cache. Only a guard in the `redirecting` phase is released then:
 * a request that is still pending is never unlocked, and there is no timer.
 */
export function useCheckoutGuard() {
  const { mutateAsync } = useCreateCheckout();
  const phaseRef = useRef<CheckoutPhase>("idle");
  const [phase, setPhase] = useState<CheckoutPhase>("idle");
  const [activeId, setActiveId] = useState<string | null>(null);
  const [failedId, setFailedId] = useState<string | null>(null);

  const start = useCallback(
    async (packageId: string): Promise<void> => {
      if (phaseRef.current !== "idle") return;
      phaseRef.current = "pending";
      setPhase("pending");
      setActiveId(packageId);
      setFailedId(null);
      try {
        await mutateAsync(packageId);
        phaseRef.current = "redirecting";
        setPhase("redirecting");
      } catch {
        phaseRef.current = "idle";
        setPhase("idle");
        setActiveId(null);
        setFailedId(packageId);
      }
    },
    [mutateAsync],
  );

  useEffect(() => {
    const onPageShow = (event: PageTransitionEvent) => {
      if (!event.persisted || phaseRef.current !== "redirecting") return;
      phaseRef.current = "idle";
      setPhase("idle");
      setActiveId(null);
    };
    window.addEventListener("pageshow", onPageShow);
    return () => window.removeEventListener("pageshow", onPageShow);
  }, []);

  return { phase, locked: phase !== "idle", activeId, failedId, start };
}

export type CheckoutGuard = ReturnType<typeof useCheckoutGuard>;
