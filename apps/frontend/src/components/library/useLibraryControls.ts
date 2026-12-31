import { useCallback, useEffect, useState } from "react";

/**
 * Search text with a debounced "applied" copy (UX-2D.1). `input` follows every keystroke; `applied` (the value
 * sent to the server) follows it after `delayMs` of quiet. Each keystroke restarts the timer; the timer is
 * cleared on unmount and whenever the input already equals the applied value (no request for typing a change
 * back). `clear` empties both at once so clearing never waits for the debounce.
 */
export function useDebouncedSearch(delayMs: number) {
  const [input, setInput] = useState("");
  const [applied, setApplied] = useState("");

  useEffect(() => {
    if (input === applied) return;
    const timer = setTimeout(() => setApplied(input), delayMs);
    return () => clearTimeout(timer);
  }, [input, applied, delayMs]);

  const clear = useCallback(() => {
    setInput("");
    setApplied("");
  }, []);

  return { input, applied, setInput, clear };
}

/**
 * Remembers that the CURRENT query (identified by `queryId`) failed while it still has no data.
 *
 * TanStack Query resets a query that has no data back to `status: "pending"` (and clears `isError`) the moment a
 * refetch starts, so `isError` alone would swap the error view for a skeleton on Retry: the Retry button would
 * unmount, focus would be lost and its pending wording could never show. The latch keeps the failure view until
 * data arrives (state adjusted during render: no effect, no loop). It is scoped to `queryId`, so a failure of one
 * filter combination never leaks into another, and it is dropped as soon as data exists.
 */
export function useFailureWithoutData(isError: boolean, hasData: boolean, queryId: string): boolean {
  const [failedId, setFailedId] = useState<string | null>(null);
  if (hasData) {
    if (failedId !== null) setFailedId(null);
  } else if (isError && failedId !== queryId) {
    setFailedId(queryId);
  }
  return !hasData && (isError || failedId === queryId);
}
