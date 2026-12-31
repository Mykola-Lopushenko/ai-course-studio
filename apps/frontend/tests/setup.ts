import "@testing-library/jest-dom/vitest";
import { afterEach } from "vitest";

// UX-3C.5CD.FIX2: an unresolved paid acceptance is persisted in localStorage, scoped per user (lib/pendingPaidAcceptance). Tests must never inherit one from an earlier test.
afterEach(async () => {
  try {
    // In-memory pending records (used when no user is known) would otherwise leak between tests. Loaded lazily so setup never pre-empts a test's own api-client mock.
    const pending = await import("@/lib/pendingPaidAcceptance");
    pending.resetPendingAcceptanceMemoryForTests();
  } catch {
    /* module unavailable in this environment */
  }
  try {
    if (typeof window !== "undefined") {
      window.localStorage.clear();
      window.sessionStorage.clear();
    }
  } catch {
    /* storage unavailable in this environment */
  }
});
