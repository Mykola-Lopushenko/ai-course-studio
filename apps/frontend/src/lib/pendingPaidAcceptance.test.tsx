import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { ApiError } from "@/lib/api-client";
import {
  classifyAcceptanceFailure,
  clearPendingAcceptance,
  isDefinitiveAcceptanceOutcome,
  keyForQuote,
  readPendingAcceptance,
  resetPendingAcceptanceMemoryForTests,
  writePendingAcceptance,
} from "@/lib/pendingPaidAcceptance";
import { PendingAcceptanceNotice } from "@/components/workspace/brief/PendingAcceptanceNotice";

/** UX-3C.5CD.FIX1 (F5). Pure persistence + classification of an unresolved paid acceptance, and its honest notice. Authored without execution (Vitest unavailable). */
afterEach(() => {
  resetPendingAcceptanceMemoryForTests();
  window.localStorage.clear();
  vi.restoreAllMocks();
});

describe("persisted idempotency key", () => {
  it("is created once per quote, reused for the same quote and survives a 'reload' (storage only)", () => {
    const first = keyForQuote("U1", "C1", "learning_outcomes_edit", "Q1");
    expect(keyForQuote("U1", "C1", "learning_outcomes_edit", "Q1")).toBe(first);
    // A reload loses component memory but not localStorage: read straight from storage.
    expect(JSON.parse(window.localStorage.getItem("acb.pendingAcceptance.v2.U1.C1.learning_outcomes_edit")!)).toMatchObject({ quoteId: "Q1", idempotencyKey: first });
    expect(readPendingAcceptance("U1", "C1", "learning_outcomes_edit")).toMatchObject({ quoteId: "Q1", idempotencyKey: first });
  });

  it("a NEW quote is a new logical attempt with a new key", () => {
    const a = keyForQuote("U1", "C1", "brief_analysis", "Q1");
    const b = keyForQuote("U1", "C1", "brief_analysis", "Q2");
    expect(b).not.toBe(a);
    expect(readPendingAcceptance("U1", "C1", "brief_analysis")?.quoteId).toBe("Q2");
  });

  it("is scoped per course and stage", () => {
    keyForQuote("U1", "C1", "brief_analysis", "Q1");
    expect(readPendingAcceptance("U1", "C2", "brief_analysis")).toBeNull();
    expect(readPendingAcceptance("U1", "C1", "learning_outcomes_edit")).toBeNull();
  });

  it("survives a CLOSED TAB (module memory gone, storage kept) for the same user, and is invisible to another user", async () => {
    keyForQuote("U1", "C1", "learning_outcomes_edit", "Q1");
    vi.resetModules(); // a new tab: no in-memory state, same localStorage
    const fresh = await import("@/lib/pendingPaidAcceptance");
    expect(fresh.readPendingAcceptance("U1", "C1", "learning_outcomes_edit")?.quoteId).toBe("Q1");
    expect(fresh.readPendingAcceptance("U2", "C1", "learning_outcomes_edit")).toBeNull();
    expect(fresh.readPendingAcceptance(null, "C1", "learning_outcomes_edit")).toBeNull();
  });

  it("a record planted under another user's key but carrying a different owner is never honoured", () => {
    window.localStorage.setItem("acb.pendingAcceptance.v2.U2.C1.brief_analysis", JSON.stringify({ quoteId: "Q9", idempotencyKey: "K9", startedAt: Date.now(), owner: "U1" }));
    expect(readPendingAcceptance("U2", "C1", "brief_analysis")).toBeNull();
  });

  it("expires after its time-to-live", () => {
    window.localStorage.setItem("acb.pendingAcceptance.v2.U1.C1.brief_analysis", JSON.stringify({ quoteId: "Q1", idempotencyKey: "K1", startedAt: Date.now() - 8 * 24 * 3600_000, owner: "U1" }));
    expect(readPendingAcceptance("U1", "C1", "brief_analysis")).toBeNull();
  });

  it("with no known user nothing is written to storage (memory only)", () => {
    keyForQuote(null, "C1", "brief_analysis", "Q1");
    expect(window.localStorage.length).toBe(0);
  });

  it("clear removes it; unreadable stored content is ignored, never trusted", () => {
    keyForQuote("U1", "C1", "brief_analysis", "Q1");
    clearPendingAcceptance("U1", "C1", "brief_analysis");
    expect(readPendingAcceptance("U1", "C1", "brief_analysis")).toBeNull();
    window.localStorage.setItem("acb.pendingAcceptance.v2.U1.C1.brief_analysis", "{not json");
    expect(readPendingAcceptance("U1", "C1", "brief_analysis")).toBeNull();
    window.localStorage.setItem("acb.pendingAcceptance.v2.U1.C1.brief_analysis", JSON.stringify({ quoteId: 5 }));
    expect(readPendingAcceptance("U1", "C1", "brief_analysis")).toBeNull();
  });

  it("stores only the quote id, key, start time and the owning user id (no content, amounts or credentials)", () => {
    writePendingAcceptance("U1", "C1", "brief_analysis", { quoteId: "Q1", idempotencyKey: "K1", startedAt: 1 });
    expect(Object.keys(JSON.parse(window.localStorage.getItem("acb.pendingAcceptance.v2.U1.C1.brief_analysis")!)).sort()).toEqual(["idempotencyKey", "owner", "quoteId", "startedAt"]); // `owner` is the user id that binds the record to one account (isolation), never a credential
  });

  it("degrades to memory when storage throws (no crash)", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("denied");
    });
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("denied");
    });
    const key = keyForQuote("U1", "C9", "brief_analysis", "Q9");
    expect(keyForQuote("U1", "C9", "brief_analysis", "Q9")).toBe(key);
  });
});

describe("classifyAcceptanceFailure", () => {
  const api = (status: number, message = "x", code: string | null = null) => new ApiError(status, message, code);
  it("is AMBIGUOUS for a lost / unreadable response and for server errors (never a definitive failure)", () => {
    expect(classifyAcceptanceFailure(new TypeError("Failed to fetch"))).toBe("ambiguous");
    expect(classifyAcceptanceFailure(new Error("The server returned an unreadable response"))).toBe("ambiguous");
    expect(classifyAcceptanceFailure(api(500))).toBe("ambiguous");
    expect(classifyAcceptanceFailure(api(503))).toBe("ambiguous");
    expect(classifyAcceptanceFailure(api(409))).toBe("ambiguous"); // unclassified conflict proves nothing
    expect(isDefinitiveAcceptanceOutcome("ambiguous")).toBe(false);
  });
  it("is definitive for explicit refusals", () => {
    expect(classifyAcceptanceFailure(api(400, "Quote has expired; request a new quote"))).toBe("expired");
    expect(classifyAcceptanceFailure(api(402, "no", "INSUFFICIENT_CREDITS"))).toBe("insufficient_credits");
    expect(classifyAcceptanceFailure(api(409, "x", "QUOTE_BASIS_SUPERSEDED"))).toBe("superseded");
    expect(classifyAcceptanceFailure(api(409, "x", "LEARNING_OUTCOMES_BASE_CHANGED"))).toBe("superseded");
    expect(classifyAcceptanceFailure(api(409, "x", "LEARNING_OUTCOMES_EXECUTION_UNAVAILABLE"))).toBe("unavailable");
    expect(classifyAcceptanceFailure(api(409, "x", "COURSE_ARCHIVED"))).toBe("archived");
    expect(classifyAcceptanceFailure(api(409, "x", "IDEMPOTENCY_KEY_CONFLICT"))).toBe("key_conflict");
    expect(classifyAcceptanceFailure(api(404, "x", "SOMETHING"))).toBe("rejected");
    expect(isDefinitiveAcceptanceOutcome("rejected")).toBe(true);
  });
});

describe("PendingAcceptanceNotice", () => {
  const base = { checkPendingAcceptance: vi.fn(async () => undefined), retryPendingAcceptance: vi.fn(async () => undefined) };
  it("renders nothing when nothing is pending", () => {
    const { container } = render(<PendingAcceptanceNotice pending={{ ...base, pendingAcceptance: { phase: "none", lastDefinitive: null } }} />);
    expect(container).toBeEmptyDOMElement();
  });
  it("an unresolved acceptance says credits may be reserved, that nothing restarts automatically, and offers Check again / Retry the same confirmation", () => {
    const check = vi.fn(async () => undefined);
    const retry = vi.fn(async () => undefined);
    render(<PendingAcceptanceNotice pending={{ checkPendingAcceptance: check, retryPendingAcceptance: retry, pendingAcceptance: { phase: "unresolved", lastDefinitive: null } }} />);
    expect(screen.getByRole("alert")).toHaveTextContent(/couldn't confirm whether your request started/i);
    expect(screen.getByRole("alert")).toHaveTextContent(/nothing will be started again automatically/i);
    expect(screen.queryByText(/failed/i)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    fireEvent.click(screen.getByRole("button", { name: "Retry the same confirmation" }));
    expect(check).toHaveBeenCalledTimes(1);
    expect(retry).toHaveBeenCalledTimes(1);
  });
  it("checking is a status, not an error", () => {
    render(<PendingAcceptanceNotice pending={{ ...base, pendingAcceptance: { phase: "checking", lastDefinitive: null } }} />);
    expect(screen.getByRole("status")).toHaveTextContent(/checking whether/i);
  });
  it.each(["expired", "insufficient_credits", "superseded", "unavailable", "archived"] as const)("a definitive '%s' refusal says nothing was started or reserved", (kind) => {
    render(<PendingAcceptanceNotice pending={{ ...base, pendingAcceptance: { phase: "none", lastDefinitive: kind } }} />);
    expect(screen.getByRole("alert")).toHaveTextContent(/nothing was started/i);
  });
});
