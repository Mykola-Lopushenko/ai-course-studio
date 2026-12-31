import type { ProviderSpendConfig } from "../providerSpend/providerSpend.config";
import {
  type ProviderSendTicket,
  genuineTicketAuthorization,
  type TicketClaim,
} from "../providerSpend/providerSpend.evidence";
import { parseFrozenTokenPricing, priceUsageWithFrozenPricing } from "../providerSpend/providerSpend.pricing";
import { extractSafeProviderDiagnostics } from "../../lib/providerTransport/safeProviderDiagnostics";
import { classifyFailure } from "./claudeErrorClassification";
import { takeOutcomeMinter, type PendingTransportResponse, type SealedTransportOutcome } from "./claudeTransportOutcome";
import { deriveTrustedExpectation, verifySlidePlanRequest, type VerifiedRequest } from "./requestVerification";

/**
 * A4-R3-4C.4C. The production Claude client and AUTHORIZED TRANSPORT. This is the ONLY production module that references the Anthropic SDK
 * (an exact, file-scoped allowlist entry in the isolation guards). Nothing in the application imports this module: it is NOT wired to a
 * worker, route or entry point, and production execution stays disabled (`PRODUCTION_EXECUTION_READY = false`).
 *
 * Lifecycle of `execute` (all identity checks happen BEFORE the exclusive claim; all untrusted content is touched only AFTER it):
 *   1. genuine ticket + complete authorization fingerprint recomputed from the authorized bindings == the ticket's persisted fingerprint
 *      (a mismatch REJECTS the caller and consumes nothing);
 *   2. atomic exclusive claim (a duplicate or rejected caller gets no settlement authority);
 *   3. snapshot + verify the untrusted request against the registered trusted expectation (failure -> ABANDONED evidence);
 *   4. lazy SDK initialisation (async; the claim is already held, so duplicates cannot race it);
 *   5. SYNCHRONOUS final block: cancellation, deadline-budget and clock cross-checks, then the single-use grant: `claim.markInvoked()` immediately
 *      followed by the SDK call in the same tick (no await in between). A synchronous SDK throw is treated as ambiguous (post-invocation).
 *
 * DEADLINE ARITHMETIC (conservative; see `computeCallBudget`): the call deadline is anchored at the authorization instant, not at "now".
 *   age    = max(0, receivedWall - authorizedAt) + (monotonicNow - receivedMono)         (a future timestamp within tolerance counts as 0)
 *   budget = wholeCallDeadlineMs - age - CLOCK_TOLERANCE_MS                               (the tolerance is ALWAYS subtracted, never added)
 *   refuse if the authorization is more than the tolerance in the future, if the window is not D+P+M, or if budget < D - M (minimum useful).
 * The budget arithmetic is UNCHANGED and monotonic. Additionally (R3-4C.4C.3) the final synchronous block runs `checkClockConsistency`:
 * wall elapsed and monotonic elapsed since the SAME receipt instant must both be valid and non-negative and differ by at most
 * CLOCK_TOLERANCE_MS, otherwise the invocation is REFUSED (claim ABANDONED, nothing sent). It is refuse-only (never extends a budget) and covers
 * the period BETWEEN RECEIPT AND INVOCATION ONLY: it gives no guarantee about a database clock change, a process suspension or remote execution
 * after invocation (those remain bounded only by the documented assumptions and the 41,000 ms window slack).
 *
 * LIMITS (stated, not hidden): a local timeout/abort is NOT proof the provider did not process or bill the request; abort only stops this
 * process from waiting and asks the SDK to cancel. JavaScript cannot interrupt a blocked event loop. The bounded caller wait is distinct from
 * the remote execution. Offline serialization tests do not prove live provider acceptance of the structured-output request (R3-7).
 */
export const CLOCK_TOLERANCE_MS = 1_000;
const PRODUCTION_BASE_URL = "https://api.anthropic.com"; // fixed: the SDK would otherwise read ANTHROPIC_BASE_URL from the environment

const minter = takeOutcomeMinter();

export type TransportTimings = Pick<ProviderSpendConfig["timings"], "wholeCallDeadlineMs" | "persistenceBudgetMs" | "safetyMarginMs">;

export type BudgetRefusal = "timings-invalid" | "timestamps-invalid" | "authorization-in-future" | "window-mismatch" | "monotonic-invalid" | "insufficient-budget";
export type CallBudget = { ok: true; budgetMs: number; ageMs: number } | { ok: false; reason: BudgetRefusal };

const parseUtc = (t: string): number => {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.(\d{3})$/.exec(t);
  return m ? Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +m[6]!, +m[7]!) : NaN;
};
const isMs = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n > 0;

/** Pure. See the arithmetic in the module header. */
export function computeCallBudget(i: {
  sendAuthorizedAt: string;
  inFlightUntil: string;
  receivedWallMs: number;
  receivedMonoMs: number;
  nowMonoMs: number;
  timings: TransportTimings;
  toleranceMs?: number;
}): CallBudget {
  const D = i.timings.wholeCallDeadlineMs, P = i.timings.persistenceBudgetMs, M = i.timings.safetyMarginMs;
  const tol = i.toleranceMs ?? CLOCK_TOLERANCE_MS;
  if (!isMs(D) || !isMs(P) || !isMs(M) || D <= M || !Number.isSafeInteger(tol) || tol < 0) return { ok: false, reason: "timings-invalid" };
  const at = parseUtc(i.sendAuthorizedAt), until = parseUtc(i.inFlightUntil);
  if (!Number.isFinite(at) || !Number.isFinite(until) || !Number.isFinite(i.receivedWallMs) || !Number.isFinite(i.receivedMonoMs) || !Number.isFinite(i.nowMonoMs))
    return { ok: false, reason: "timestamps-invalid" };
  if (until - at !== D + P + M) return { ok: false, reason: "window-mismatch" };
  if (at - i.receivedWallMs > tol) return { ok: false, reason: "authorization-in-future" };
  const elapsed = i.nowMonoMs - i.receivedMonoMs;
  if (elapsed < 0) return { ok: false, reason: "monotonic-invalid" };
  const age = Math.max(0, i.receivedWallMs - at) + elapsed;
  const budget = Math.floor(D - age - tol);
  if (budget < D - M) return { ok: false, reason: "insufficient-budget" };
  return { ok: true, budgetMs: budget, ageMs: age };
}

/** Reasons the FINAL pre-invocation clock cross-check refuses (R3-4C.4C.3). */
export type ClockRefusal = "clock-invalid" | "wall-backward" | "monotonic-backward" | "clock-divergence";
export type ClockCheck = { ok: true } | { ok: false; reason: ClockRefusal };

/**
 * Pure, REFUSE-ONLY cross-check of the wall clock against the monotonic clock over the SAME interval: the time since the genuine ticket's
 * recorded receipt instant. It never changes the call budget (it can only veto the invocation). It covers the period BETWEEN receipt and
 * invocation only; it says nothing about the call itself, a database clock change, or a process suspension after invocation.
 * Refused when any reading is invalid, either elapsed value is negative, or the two elapsed values differ by more than the tolerance.
 */
export function checkClockConsistency(i: { receivedWallMs: number; receivedMonoMs: number; nowWallMs: number; nowMonoMs: number; toleranceMs?: number }): ClockCheck {
  const tol = i.toleranceMs ?? CLOCK_TOLERANCE_MS;
  const all = [i.receivedWallMs, i.receivedMonoMs, i.nowWallMs, i.nowMonoMs];
  if (!all.every((n) => typeof n === "number" && Number.isFinite(n)) || !Number.isSafeInteger(tol) || tol < 0) return { ok: false, reason: "clock-invalid" };
  const wallElapsed = i.nowWallMs - i.receivedWallMs;
  const monoElapsed = i.nowMonoMs - i.receivedMonoMs;
  if (!Number.isFinite(wallElapsed) || !Number.isFinite(monoElapsed)) return { ok: false, reason: "clock-invalid" };
  if (wallElapsed < 0) return { ok: false, reason: "wall-backward" };
  if (monoElapsed < 0) return { ok: false, reason: "monotonic-backward" };
  if (Math.abs(wallElapsed - monoElapsed) > tol) return { ok: false, reason: "clock-divergence" };
  return { ok: true };
}

export interface TransportRuntime {
  monoNowMs(): number;
  /** Wall-clock milliseconds (Date.now). Used ONLY by the final pre-invocation cross-check. */
  wallNowMs(): number;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
}
const REAL_RUNTIME: TransportRuntime = {
  monoNowMs: () => performance.now(),
  wallNowMs: () => Date.now(),
  setTimer: (fn, ms) => setTimeout(fn, ms),
  clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

interface SdkClientLike {
  messages: { create(body: unknown, options: { signal: AbortSignal; maxRetries: number; timeout: number }): Promise<unknown> };
}
type SdkCtor = new (opts: Record<string, unknown>) => SdkClientLike;
export interface TransportSdkDeps {
  loadSdk: () => Promise<{ default: SdkCtor }>;
  fetch?: unknown;
}
const loadRealSdk = async (): Promise<{ default: SdkCtor }> => (await import("@anthropic-ai/sdk")) as unknown as { default: SdkCtor };

export interface AuthorizedCallInput {
  /** The ticket returned by the spend service's `acquireSend`. */
  ticket: ProviderSendTicket;
  /** The COMPLETE authorized bindings that were passed to `acquireSend` (their fingerprint must equal the ticket's). */
  authorization: unknown;
  /** UNTRUSTED request content: { model, maxTokens, system, user, outputSchema }. */
  request: unknown;
  /** Optional external cancellation. */
  signal?: AbortSignal;
  /**
   * R3-4D.5 (D-C4.75, approved G2-C + G2-A, Q9). REQUIRED, with no permissive default. Awaited AFTER the asynchronous SDK initialisation and BEFORE the
   * final synchronous block (budget, clock, `markInvoked`, SDK call). Only a literal `true` lets the invocation continue; `false`, any other value, a
   * synchronous throw or a rejection abandons the claim (genuine ABANDONED evidence, nothing sent). The wait is interruptible by `signal` (see
   * `awaitOwnershipVerification`). It adds no timer: a verification that never settles while the signal never aborts stays pending.
   */
  verifyOwnership: () => Promise<boolean>;
}
export type RejectedReason = "ticket-invalid" | "authorization-mismatch" | "claim-unavailable" | "ownership-verifier-missing";
export type AbandonReason =
  | "request-snapshot-rejected"
  | `request-verification-failed:${string}`
  | "missing-credentials"
  | "sdk-load-failed"
  | "client-init-failed"
  | "cancelled-before-invocation"
  | "ownership-lost-before-invocation"
  | "ownership-verification-failed"
  | `budget-refused:${BudgetRefusal}`
  | `clock-check-refused:${ClockRefusal}`;
export type AuthorizedCallResult =
  /** No claim was taken and NO settlement authority is granted. */
  | { status: "REJECTED"; reason: RejectedReason }
  /** The legitimate owner failed BEFORE invocation; `outcome` maps to PROVEN_NOT_SENT. */
  | { status: "NOT_SENT"; reason: AbandonReason; outcome: SealedTransportOutcome | null }
  /** The SDK returned a priceable, structurally usable response; the PLATFORM's schema verdict is still pending. */
  | { status: "RESPONSE_PENDING_VERDICT"; pending: PendingTransportResponse }
  /** Invoked, but no usable response: `outcome` maps to UNKNOWN_COST or FAILED_KNOWN_COST. Never PROVEN_NOT_SENT. */
  | { status: "INVOKED_FAILED"; terminal: "failure" | "timeout" | "cancelled" | "unusable-response"; outcome: SealedTransportOutcome | null };

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const REQ_ID = /^[A-Za-z0-9_.-]{1,128}$/;

type OwnershipGate = "owned" | "not-owned" | "failed" | "aborted";

/**
 * R3-4D.5 (Q9). Waits for the caller's ownership verification, FIRST COMPLETION WINS between the verification and the existing abort signal.
 *  - An already-aborted signal resolves "aborted" WITHOUT calling the verifier.
 *  - Only a literal `true` is "owned"; `false`, any other value, a synchronous throw and a rejection are fail-closed ("not-owned" / "failed").
 *  - A verification settling after the abort (or after another completion) is a no-op, and a late rejection is HANDLED (no unhandled rejection).
 *  - The abort listener registered here is removed on every completed path.
 * No timer is created. This interrupts the wait only: it does not cancel the underlying database read, and it is not a deadline. A verification that
 * never settles while the signal never aborts leaves this promise pending.
 */
function awaitOwnershipVerification(verify: () => Promise<boolean>, signal: AbortSignal | undefined): Promise<OwnershipGate> {
  return new Promise<OwnershipGate>((resolve) => {
    let done = false;
    let onAbort: (() => void) | null = null;
    const finish = (g: OwnershipGate) => {
      if (done) return;
      done = true;
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
      resolve(g);
    };
    if (signal?.aborted) { finish("aborted"); return; }
    if (signal) {
      onAbort = () => finish("aborted");
      signal.addEventListener("abort", onAbort, { once: true });
    }
    let p: unknown;
    try { p = verify(); } catch { finish("failed"); return; }
    Promise.resolve(p).then(
      (ok) => finish(ok === true ? "owned" : "not-owned"),
      () => finish("failed"),
    );
  });
}

type Terminal = { kind: "response"; value: unknown } | { kind: "error"; error: unknown } | { kind: "timeout" } | { kind: "cancelled" };

function createTransport(opts: { timings: TransportTimings; getApiKey: () => string | undefined; deps?: TransportSdkDeps; runtime?: TransportRuntime }) {
  const rt = opts.runtime ?? REAL_RUNTIME;
  const deps: TransportSdkDeps = opts.deps ?? { loadSdk: loadRealSdk };
  let clientPromise: Promise<SdkClientLike> | null = null;
  let sdkInitCount = 0;

  /** Lazy, memoised SDK initialisation. maxRetries is ALWAYS 0; the endpoint and auth token are fixed (never from the environment). */
  function ensureClient(): Promise<SdkClientLike> {
    if (clientPromise) return clientPromise;
    const p = (async () => {
      const key = opts.getApiKey();
      if (typeof key !== "string" || key.length === 0) throw new Error("missing-credentials");
      let mod: { default: SdkCtor };
      try {
        mod = await deps.loadSdk();
      } catch {
        throw new Error("sdk-load-failed");
      }
      try {
        sdkInitCount++;
        return new mod.default({ apiKey: key, authToken: null, baseURL: PRODUCTION_BASE_URL, maxRetries: 0, ...(deps.fetch ? { fetch: deps.fetch } : {}) });
      } catch {
        throw new Error("client-init-failed");
      }
    })();
    clientPromise = p;
    p.catch(() => { if (clientPromise === p) clientPromise = null; });
    return p;
  }

  async function execute(input: AuthorizedCallInput): Promise<AuthorizedCallResult> {
    // Every member of the caller's input object is read EXACTLY ONCE, before anything is validated or consumed.
    if (typeof input !== "object" || input === null) return { status: "REJECTED", reason: "ticket-invalid" };
    const { ticket, authorization, request: untrustedRequest, signal, verifyOwnership } = input;
    // R3-4D.5: a missing or invalid verifier is refused BEFORE anything is validated or claimed (nothing is consumed, no settlement authority is granted).
    if (typeof verifyOwnership !== "function") return { status: "REJECTED", reason: "ownership-verifier-missing" };
    // ---- 1. identity (consumes nothing) --------------------------------------------------------------------------------------
    const auth = genuineTicketAuthorization(ticket);
    if (!auth) return { status: "REJECTED", reason: "ticket-invalid" };
    const expectation = deriveTrustedExpectation(authorization, auth.authorizationFingerprint);
    if (!expectation) return { status: "REJECTED", reason: "authorization-mismatch" };
    // ---- 2. atomic exclusive claim --------------------------------------------------------------------------------------------
    const claim: TicketClaim | null = ticket.claim({ attemptId: auth.attemptId, jobId: auth.jobId, authorizationFingerprint: auth.authorizationFingerprint });
    if (!claim) return { status: "REJECTED", reason: "claim-unavailable" };
    const abandon = (reason: AbandonReason, request: VerifiedRequest | null = null): AuthorizedCallResult => {
      claim.abandon();
      return { status: "NOT_SENT", reason, outcome: minter.notSent({ claim, request }) };
    };
    // ---- 3. untrusted content: snapshot + verify (only the legitimate owner gets here) ------------------------------------------
    const v = verifySlidePlanRequest(untrustedRequest, expectation);
    if (!v.ok) return abandon(v.reason === "snapshot-rejected" ? "request-snapshot-rejected" : `request-verification-failed:${v.reason}`);
    const request = v.request;
    if (signal?.aborted) return abandon("cancelled-before-invocation", request);
    // ---- 4. lazy SDK initialisation (async) --------------------------------------------------------------------------------------
    let client: SdkClientLike;
    try {
      client = await ensureClient();
    } catch (e) {
      const m = e instanceof Error ? e.message : "";
      return abandon(m === "missing-credentials" ? "missing-credentials" : m === "sdk-load-failed" ? "sdk-load-failed" : "client-init-failed", request);
    }
    // ---- 4b. final ownership verification (R3-4D.5, async, abort-aware) ------------------------------------------------------------
    // Everything below (signal re-check, budget, clock, grant, SDK call) is evaluated AFTER this await, so no earlier reading can be stale.
    const gate = await awaitOwnershipVerification(verifyOwnership, signal);
    if (gate === "aborted") return abandon("cancelled-before-invocation", request);
    if (gate === "not-owned") return abandon("ownership-lost-before-invocation", request);
    if (gate === "failed") return abandon("ownership-verification-failed", request);
    // ---- 5. SYNCHRONOUS final block: checks, then the single-use grant, then the SDK call (no await in between) ------------------
    if (signal?.aborted) return abandon("cancelled-before-invocation", request);
    const budgetNowMono = rt.monoNowMs(); // ONE monotonic reading feeds both the budget and the absolute deadline below
    const budget = computeCallBudget({ sendAuthorizedAt: auth.sendAuthorizedAt, inFlightUntil: auth.inFlightUntil, receivedWallMs: auth.receivedWallMs, receivedMonoMs: auth.receivedMonoMs, nowMonoMs: budgetNowMono, timings: opts.timings });
    if (!budget.ok) return abandon(`budget-refused:${budget.reason}`, request);
    const deadlineMono = budgetNowMono + budget.budgetMs;
    // FINAL pre-invocation clock cross-check (R3-4C.4C.3): refuse-only, same synchronous block (no await before the grant and the SDK call).
    let nowWall = Number.NaN;
    try { nowWall = rt.wallNowMs(); } catch { /* an unreadable clock is refused as invalid */ }
    const clock = checkClockConsistency({ receivedWallMs: auth.receivedWallMs, receivedMonoMs: auth.receivedMonoMs, nowWallMs: nowWall, nowMonoMs: budgetNowMono });
    if (!clock.ok) return abandon(`clock-check-refused:${clock.reason}`, request);

    const controller = new AbortController();
    const body = Object.freeze({
      model: request.model,
      max_tokens: request.maxTokens,
      system: request.system,
      messages: [{ role: "user", content: request.user }],
      // Not modelled by SDK 0.40.1's types; passed as request-body data exactly as the experimental transport and legacy provider do.
      output_config: { format: { type: "json_schema", schema: request.outputSchema } },
    });
    let granted = true; // single-use grant: a private closure; it cannot be transferred, reused or pointed at another request or client
    const invokeOnce = (): Promise<unknown> => {
      if (!granted) throw new Error("invocation grant already consumed");
      granted = false;
      claim.markInvoked(); // irreversible: from here PROVEN_NOT_SENT is unavailable
      return client.messages.create(body, { signal: controller.signal, maxRetries: 0, timeout: budget.budgetMs });
    };

    const terminal = await new Promise<Terminal>((resolve) => {
      let done = false;
      let timer: unknown = null;
      let onAbort: (() => void) | null = null;
      const finish = (t: Terminal) => {
        if (done) return; // first terminal outcome wins; later completions are discarded
        done = true;
        if (timer !== null) rt.clearTimer(timer);
        if (signal && onAbort) signal.removeEventListener("abort", onAbort);
        // The deadline and cancellation also govern COMPLETION: a response or error that is only processed after the deadline has passed
        // (timer callback not yet run) or after cancellation became visible (abort event not yet delivered) is NOT accepted as an outcome.
        // External cancellation takes precedence when it is already visible at the instant a deadline fires.
        let final: Terminal = t;
        if (t.kind === "response" || t.kind === "error") {
          if (signal?.aborted) final = { kind: "cancelled" };
          else if (rt.monoNowMs() >= deadlineMono) final = { kind: "timeout" };
        } else if (t.kind === "timeout" && signal?.aborted) final = { kind: "cancelled" };
        if (final.kind === "timeout" || final.kind === "cancelled") {
          try { controller.abort(); } catch { /* best effort */ }
        }
        resolve(final);
      };
      timer = rt.setTimer(() => finish({ kind: "timeout" }), budget.budgetMs);
      if (signal) {
        onAbort = () => finish({ kind: "cancelled" });
        signal.addEventListener("abort", onAbort, { once: true });
      }
      let p: Promise<unknown>;
      try {
        p = invokeOnce();
      } catch (e) {
        finish({ kind: "error", error: e }); // synchronous SDK throw AFTER the claim is INVOKED: conservative
        return;
      }
      // handlers on BOTH branches: a late fulfilment or rejection after the terminal outcome is a no-op and never an unhandled rejection
      Promise.resolve(p).then((value) => finish({ kind: "response", value }), (error) => finish({ kind: "error", error }));
    });

    return classify(terminal, claim, request, expectation.pricing);
  }

  function classify(t: Terminal, claim: TicketClaim, request: VerifiedRequest, pricing: Readonly<Record<string, unknown>>): AuthorizedCallResult {
    if (t.kind === "timeout" || t.kind === "cancelled") {
      const category = t.kind === "timeout" ? "timeout" : "cancelled";
      return { status: "INVOKED_FAILED", terminal: t.kind, outcome: minter.ambiguous({ claim, request, errorCategory: category }) };
    }
    if (t.kind === "error") {
      const e = isRecord(t.error) ? t.error : {};
      const diag = extractSafeProviderDiagnostics(t.error, { requestTexts: [request.system, request.user] });
      const c = classifyFailure({ name: typeof e.name === "string" ? e.name : undefined, httpStatus: typeof e.status === "number" ? e.status : undefined, diagnostics: diag });
      const rid = diag.requestId && REQ_ID.test(diag.requestId) ? diag.requestId : undefined;
      return {
        status: "INVOKED_FAILED",
        terminal: "failure",
        outcome: minter.ambiguous({ claim, request, errorCategory: c.errorCategory, ...(c.httpStatus !== undefined ? { httpStatus: c.httpStatus } : {}), ...(rid ? { providerRequestId: rid } : {}) }),
      };
    }
    // SDK-level completion. Not yet transport success, and certainly not platform acceptance.
    const res = t.value;
    const rid = isRecord(res) && typeof res._request_id === "string" && REQ_ID.test(res._request_id) ? res._request_id : undefined;
    const meta = rid ? { providerRequestId: rid } : {};
    const usage = isRecord(res) && isRecord(res.usage) ? res.usage : undefined;
    const px = parseFrozenTokenPricing(pricing);
    const priceable = px !== null && usage !== undefined && priceUsageWithFrozenPricing(px, usage) !== null; // validity check only; cost stays the spend service's
    if (!priceable) {
      // Never zero: an invoked call with missing or invalid usage is UNKNOWN_COST.
      return { status: "INVOKED_FAILED", terminal: "unusable-response", outcome: minter.ambiguous({ claim, request, errorCategory: "usage-invalid", ...meta }) };
    }
    const r = res as Record<string, unknown>;
    let text = "";
    let usable = Array.isArray(r.content);
    if (Array.isArray(r.content)) {
      for (const b of r.content) {
        if (!isRecord(b)) { usable = false; continue; }
        if (b.type === "text" && typeof b.text === "string") text += b.text;
        else if (b.type === "thinking" || b.type === "redacted_thinking") continue;
        else usable = false;
      }
    }
    const model = typeof r.model === "string" ? r.model : null;
    const stop = typeof r.stop_reason === "string" ? r.stop_reason : null;
    const category = !usable || text.length === 0 ? "response-malformed" : model !== request.model ? "response-model-mismatch" : stop !== "end_turn" ? "response-stop-reason" : null;
    if (category) {
      return { status: "INVOKED_FAILED", terminal: "unusable-response", outcome: minter.failedWithUsage({ claim, request, usage, errorCategory: category, ...meta }) };
    }
    const pending = minter.pendingResponse({ claim, request, usage, rawText: text, stopReason: stop, model, ...meta });
    return pending ? { status: "RESPONSE_PENDING_VERDICT", pending } : { status: "INVOKED_FAILED", terminal: "unusable-response", outcome: minter.ambiguous({ claim, request, errorCategory: "outcome-conflict", ...meta }) };
  }

  return { execute, sdkInitCount: () => sdkInitCount };
}

function validateTimings(t: TransportTimings): TransportTimings {
  if (!t || !isMs(t.wholeCallDeadlineMs) || !isMs(t.persistenceBudgetMs) || !isMs(t.safetyMarginMs) || t.wholeCallDeadlineMs <= t.safetyMarginMs) throw new RangeError("invalid transport timings");
  return Object.freeze({ wholeCallDeadlineMs: t.wholeCallDeadlineMs, persistenceBudgetMs: t.persistenceBudgetMs, safetyMarginMs: t.safetyMarginMs });
}

export interface AuthorizedClaudeTransport {
  execute(input: AuthorizedCallInput): Promise<AuthorizedCallResult>;
}
/**
 * The production factory. There is deliberately no option for an endpoint, SDK options, a client, a fetch or a retry count. Credentials are
 * supplied by a resolver that is read lazily, only after a claim is held. NOT wired anywhere in this milestone.
 */
export function createAuthorizedClaudeTransport(options: { timings: TransportTimings; getApiKey: () => string | undefined }): AuthorizedClaudeTransport {
  const t = createTransport({ timings: validateTimings(options.timings), getApiKey: options.getApiKey });
  return Object.freeze({ execute: t.execute });
}
/** TEST SEAM ONLY (a source scan pins that no production module references it): injects a fake SDK loader, a recording fetch and a runtime. */
export function createAuthorizedClaudeTransportForTesting(options: { timings: TransportTimings; getApiKey: () => string | undefined; deps?: TransportSdkDeps; runtime?: TransportRuntime }): AuthorizedClaudeTransport & { sdkInitCount(): number } {
  const t = createTransport({ ...options, timings: validateTimings(options.timings) });
  return Object.freeze({ execute: t.execute, sdkInitCount: t.sdkInitCount });
}
