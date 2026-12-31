import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api-client";
import { UNRESOLVED_MESSAGE, classifyReconciliationRead, classifyRemovalFailure, runWithWaitLimit, unresolvedAfterRefusal } from "./removalOutcome";

/** UX-3C.5CD R5.FIX5.D. PREPARED, NOT RUN by the implementer. Only OUR coded application refusals are definitive; everything else may still commit. */
describe("classifyRemovalFailure", () => {
  it.each(["CANONICAL_HIDE_CURRENT_CONFIRMED", "CANONICAL_HIDE_ACTIVE_DRAFT", "CANONICAL_HIDE_NOT_HISTORICAL", "COURSE_ARCHIVED"])("the coded application refusal %s is definitive", (code) => {
    expect(classifyRemovalFailure(new ApiError(409, "x", code)).kind).toBe("refused");
  });

  it.each([
    ["a network failure", new TypeError("Failed to fetch")],
    ["a timeout abort", new DOMException("aborted", "AbortError")],
    ["408", new ApiError(408, "x")],
    ["429", new ApiError(429, "x")],
    ["500", new ApiError(500, "x")],
    ["502", new ApiError(502, "x")],
    ["504", new ApiError(504, "x")],
    ["an uncoded 400", new ApiError(400, "x")],
    ["an uncoded 401", new ApiError(401, "x")],
    ["an uncoded 403", new ApiError(403, "x")],
    ["an uncoded 404", new ApiError(404, "x")],
    ["an uncoded 409", new ApiError(409, "x")],
    ["an uncoded 422", new ApiError(422, "x")],
    ["a coded 409 that is NOT one of ours", new ApiError(409, "x", "SOMETHING_ELSE")],
    ["a non-error value", "boom"],
  ])("%s is unresolved: the original request may still commit", (_n, err) => {
    expect(classifyRemovalFailure(err)).toEqual({ kind: "unresolved", message: UNRESOLVED_MESSAGE });
  });

  it("the coded removed-from-history answer confirms the removal", () => {
    expect(classifyRemovalFailure(new ApiError(404, "x", "CANONICAL_VERSION_REMOVED_FROM_HISTORY"))).toEqual({ kind: "removed" });
  });
});

describe("classifyReconciliationRead", () => {
  it("a readable version proves nothing about a request that may still be queued", () => {
    expect(classifyReconciliationRead({ ok: true })).toEqual({ kind: "unresolved", message: UNRESOLVED_MESSAGE });
  });
  it("only the coded removed 404 is conclusive; any other error stays unresolved", () => {
    expect(classifyReconciliationRead({ ok: false, error: new ApiError(404, "x", "CANONICAL_VERSION_REMOVED_FROM_HISTORY") })).toEqual({ kind: "removed" });
    expect(classifyReconciliationRead({ ok: false, error: new ApiError(404, "x") }).kind).toBe("unresolved");
    expect(classifyReconciliationRead({ ok: false, error: new TypeError("net") }).kind).toBe("unresolved");
    expect(classifyReconciliationRead({ ok: false, error: new ApiError(500, "x") }).kind).toBe("unresolved");
  });
});

describe("unresolvedAfterRefusal", () => {
  it("states both the retry's refusal and the earlier uncertainty, and is never a refusal", () => {
    const o = unresolvedAfterRefusal("This version can't be removed from history.");
    expect(o.kind).toBe("unresolved");
    expect((o as { message: string }).message).toContain("This version can't be removed from history.");
    expect((o as { message: string }).message).toContain("An earlier request for this version may still have completed");
  });
});

describe("runWithWaitLimit (the bounded client wait)", () => {
  afterEach(() => vi.useRealTimers());

  it("returns the settled value, or the failure, when the request ends within the limit; its timer and registration are gone", async () => {
    vi.useFakeTimers();
    const cleanups = new Set<() => void>();
    expect(await runWithWaitLimit(async () => 7, 1000, cleanups)).toEqual({ status: "ok", value: 7 });
    expect(await runWithWaitLimit(async () => Promise.reject(new Error("x")), 1000, cleanups)).toMatchObject({ status: "failed" });
    expect(cleanups.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a request that never answers becomes a TIMEOUT (never a failure); the client request is aborted but a late result is still delivered through `late`", async () => {
    vi.useFakeTimers();
    const cleanups = new Set<() => void>();
    let finish!: (v: string) => void;
    let seen: AbortSignal | undefined;
    const pending = runWithWaitLimit((signal) => { seen = signal; return new Promise<string>((r) => (finish = r)); }, 1000, cleanups);
    await vi.advanceTimersByTimeAsync(999);
    expect(seen!.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const result = await pending;
    expect(result.status).toBe("timeout");
    expect(seen!.aborted).toBe(true); // the wait stopped; nothing says the server cancelled anything
    expect(cleanups.size).toBe(0);
    finish("late");
    expect(await (result as { late: Promise<unknown> }).late).toEqual({ status: "ok", value: "late" });
  });

  it("cleanups stop a pending wait (unmount): the timer is cleared and the request aborted", async () => {
    vi.useFakeTimers();
    const cleanups = new Set<() => void>();
    let seen: AbortSignal | undefined;
    void runWithWaitLimit((signal) => { seen = signal; return new Promise<string>(() => undefined); }, 1000, cleanups);
    expect(cleanups.size).toBe(1);
    expect(vi.getTimerCount()).toBe(1);
    for (const stop of [...cleanups]) stop();
    expect(seen!.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});
