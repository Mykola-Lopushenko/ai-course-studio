import { types } from "node:util";
import { snapshotJsonValue } from "./immutableSnapshot";
import { isVerifiedRequest, type VerifiedRequest } from "./requestVerification";
import {
  type FirstSettlementInput,
  type SealedKnownCostEvidence,
  type TicketClaim,
  genuineClaimBinding,
  genuineClaimState,
  takeEvidenceSupersessor,
  takeSealedEvidenceRegistrar,
  type PublicationExecution,
} from "../providerSpend/providerSpend.evidence";
import { type CapabilityHolder, grantOnce, holderOfCaller } from "../providerSpend/providerSpend.capability";

/** Held privately by this module (granted by caller identity: this file). It is how known-cost outcomes become SEALED EVIDENCE the spend service can verify. */
const registrar = takeSealedEvidenceRegistrar();
/** R3-4C.5B.4: held privately; it can only supersede TENTATIVE evidence against a genuine, matching, unconsumed rollback witness. */
const supersessor = takeEvidenceSupersessor();

/**
 * A4-R3-4C.4B/4C. Trusted transport outcomes and their settlement mapping. PURE; no SDK.
 *
 * PRIVATE MINTING (R3-4C.4C): there is no exported function that creates an outcome. `takeOutcomeMinter()` returns the one minter, ONCE per
 * module instance; the authorized transport takes it at module load and never exposes it. A source scan pins that only the transport
 * module references it. A genuine claim alone is therefore NOT enough to create an outcome: the minter also requires the exact verified
 * request (private registry, bound to the same authorization fingerprint as the claim). Public fields of outcomes are informational only; the
 * mapper trusts only the private records.
 *
 * Every minter input is read EXACTLY ONCE through own data descriptors (accessors and proxies rejected before any callback), usage is
 * snapshotted and deeply frozen, and the claim is an opaque capability that is validated once and stored by reference (never cloned).
 *
 * Mapping (first outcome per claim fixes; identical resubmission returns the same object; conflicting is rejected):
 *   NOT_SENT -> PROVEN_NOT_SENT (ABANDONED claim) | AMBIGUOUS -> UNKNOWN_COST | FAILED(+usage) -> FAILED_KNOWN_COST
 *   RESPONSE + ACCEPTED -> COMPLETED_KNOWN_COST | RESPONSE + REJECTED -> FAILED_KNOWN_COST
 * An SDK-level success is only a PENDING response: it becomes COMPLETED only after the platform's own schema verdict.
 *
 * KNOWN-COST EVIDENCE (R3-4C.4C.1): FAILED-with-usage and RESPONSE outcomes also register SEALED KNOWN-COST EVIDENCE in the SDK-free evidence
 * registry of the spend module (via a take-once registrar that only this module holds). The settlement command carries that evidence, not
 * usage: `settleAttempt` reads usage, request id, status and error category from the evidence's private record, so a caller can no longer
 * settle fabricated usage next to a genuine claim. If evidence cannot be registered (for example malformed metadata) the outcome degrades to
 * AMBIGUOUS (UNKNOWN_COST), never to a fabricated known cost.
 */
export type OutcomeKind = "NOT_SENT" | "AMBIGUOUS" | "FAILED" | "RESPONSE";
export interface SealedTransportOutcome {
  readonly kind: OutcomeKind;
}
export interface PendingTransportResponse {
  readonly kind: "PENDING_RESPONSE";
  /** Informational: the provider text awaiting the PLATFORM's schema verdict. */
  readonly rawText: string;
  readonly stopReason: string | null;
  readonly model: string | null;
}

interface OutRecord {
  kind: OutcomeKind;
  claim: TicketClaim;
  request: VerifiedRequest | null;
  usage?: unknown;
  providerRequestId?: string;
  httpStatus?: number;
  errorCategory?: string;
  verdict?: "ACCEPTED" | "REJECTED";
  evidence?: SealedKnownCostEvidence;
  command: Readonly<FirstSettlementInput> | null;
}
interface PendingRecord {
  claim: TicketClaim;
  request: VerifiedRequest;
  usage: unknown;
  providerRequestId?: string;
  httpStatus?: number;
  sig: string;
}
interface ClaimEntry {
  /** Signature of the FIRST creation for this claim (outcome content, or the pending response). */
  sig: string;
  outcome: SealedTransportOutcome | null;
  pending: PendingTransportResponse | null;
  verdict: "ACCEPTED" | "REJECTED" | null;
  /** True only while the ACCEPTED evidence is TENTATIVE (atomic publication path). */
  tentative?: boolean;
}
const outcomes = new WeakMap<object, OutRecord>();
const pendings = new WeakMap<object, PendingRecord>();
const byClaim = new WeakMap<object, ClaimEntry>();

function readOnce(input: unknown, allowed: readonly string[]): Record<string, unknown> | null {
  if (typeof input !== "object" || input === null || Array.isArray(input) || types.isProxy(input)) return null;
  const proto = Object.getPrototypeOf(input);
  if (proto !== Object.prototype && proto !== null) return null;
  const out: Record<string, unknown> = Object.create(null);
  for (const k of Reflect.ownKeys(input)) {
    if (typeof k === "symbol" || !allowed.includes(k)) return null;
    const d = Object.getOwnPropertyDescriptor(input, k);
    if (!d || !("value" in d) || !d.enumerable) return null; // an accessor is rejected WITHOUT being called
    out[k] = d.value;
  }
  return out;
}
const optStr = (v: unknown): string | undefined | null => (v === undefined ? undefined : typeof v === "string" ? v : null);
const optNum = (v: unknown): number | undefined | null => (v === undefined ? undefined : typeof v === "number" ? v : null);

export interface OutcomeMinter {
  notSent(input: { claim: TicketClaim; request?: VerifiedRequest | null }): SealedTransportOutcome | null;
  ambiguous(input: { claim: TicketClaim; request: VerifiedRequest; errorCategory?: string; httpStatus?: number; providerRequestId?: string }): SealedTransportOutcome | null;
  failedWithUsage(input: { claim: TicketClaim; request: VerifiedRequest; usage: unknown; errorCategory: string; httpStatus?: number; providerRequestId?: string }): SealedTransportOutcome | null;
  pendingResponse(input: { claim: TicketClaim; request: VerifiedRequest; usage: unknown; rawText: string; stopReason: string | null; model: string | null; httpStatus?: number; providerRequestId?: string }): PendingTransportResponse | null;
}

/** Common validation: one read of the claim and request, one state check, identity bound to the same authorization fingerprint. */
function common(claim: unknown, request: unknown, need: "ABANDONED" | "INVOKED", requestRequired: boolean): { claim: TicketClaim; request: VerifiedRequest | null } | null {
  const state = genuineClaimState(claim);
  const binding = genuineClaimBinding(claim);
  if (state !== need || !binding) return null;
  if (request === null || request === undefined) return requestRequired ? null : { claim: claim as TicketClaim, request: null };
  if (!isVerifiedRequest(request) || request.authorizationFingerprint !== binding.authorizationFingerprint) return null;
  return { claim: claim as TicketClaim, request };
}
function sigOf(parts: unknown[]): string {
  return JSON.stringify(parts);
}
function register(kind: OutcomeKind, c: { claim: TicketClaim; request: VerifiedRequest | null }, extra: Partial<OutRecord>, sig: string): SealedTransportOutcome | null {
  const prior = byClaim.get(c.claim);
  if (prior) return prior.outcome !== null && prior.sig === sig ? prior.outcome : null; // first outcome fixes; identical is safe; conflicting rejected
  const sealed: SealedTransportOutcome = Object.freeze({ kind });
  outcomes.set(sealed, { kind, claim: c.claim, request: c.request, command: null, ...extra });
  byClaim.set(c.claim, { sig, outcome: sealed, pending: null, verdict: null });
  return sealed;
}
const requestRef = (r: VerifiedRequest | null): string => (r ? r.authorizationFingerprint + ":" + r.model + ":" + r.estimatedInputTokensWithMargin : "none");

function buildMinter(): OutcomeMinter {
  const minter: OutcomeMinter = {
    notSent(input) {
      const f = readOnce(input, ["claim", "request"]);
      if (!f) return null;
      const c = common(f.claim, f.request, "ABANDONED", false);
      if (!c) return null;
      return register("NOT_SENT", c, {}, sigOf(["NOT_SENT", requestRef(c.request)]));
    },
    ambiguous(input) {
      const f = readOnce(input, ["claim", "request", "errorCategory", "httpStatus", "providerRequestId"]);
      if (!f) return null;
      const ec = optStr(f.errorCategory), hs = optNum(f.httpStatus), rid = optStr(f.providerRequestId);
      if (ec === null || hs === null || rid === null) return null;
      const c = common(f.claim, f.request, "INVOKED", true);
      if (!c) return null;
      return register("AMBIGUOUS", c, { errorCategory: ec, httpStatus: hs, providerRequestId: rid }, sigOf(["AMBIGUOUS", requestRef(c.request), ec, hs, rid]));
    },
    failedWithUsage(input) {
      const f = readOnce(input, ["claim", "request", "usage", "errorCategory", "httpStatus", "providerRequestId"]);
      if (!f) return null;
      const ec = optStr(f.errorCategory), hs = optNum(f.httpStatus), rid = optStr(f.providerRequestId);
      if (typeof ec !== "string" || hs === null || rid === null) return null;
      let usage: unknown;
      try { usage = snapshotJsonValue(f.usage); } catch { return null; }
      const c = common(f.claim, f.request, "INVOKED", true);
      if (!c) return null;
      const evidence = registrar({ claim: c.claim, settlement: "FAILED_KNOWN_COST", usage, errorCategory: ec, ...(hs !== undefined ? { httpStatus: hs } : {}), ...(rid !== undefined ? { providerRequestId: rid } : {}) });
      if (!evidence) return register("AMBIGUOUS", c, { errorCategory: "evidence-invalid", ...(hs !== undefined ? { httpStatus: hs } : {}) }, sigOf(["AMBIGUOUS", requestRef(c.request), "evidence-invalid", hs ?? null, null]));
      return register("FAILED", c, { usage, errorCategory: ec, httpStatus: hs, providerRequestId: rid, evidence }, sigOf(["FAILED", requestRef(c.request), ec, hs, rid, usage]));
    },
    pendingResponse(input) {
      const f = readOnce(input, ["claim", "request", "usage", "rawText", "stopReason", "model", "httpStatus", "providerRequestId"]);
      if (!f) return null;
      const hs = optNum(f.httpStatus), rid = optStr(f.providerRequestId);
      if (hs === null || rid === null || typeof f.rawText !== "string" || (f.stopReason !== null && typeof f.stopReason !== "string") || (f.model !== null && typeof f.model !== "string")) return null;
      let usage: unknown;
      try { usage = snapshotJsonValue(f.usage); } catch { return null; }
      const c = common(f.claim, f.request, "INVOKED", true);
      if (!c || !c.request) return null;
      const sig = sigOf(["PENDING", requestRef(c.request), hs, rid, usage, f.rawText.length, f.stopReason, f.model]);
      const prior = byClaim.get(c.claim);
      if (prior) return prior.pending !== null && prior.sig === sig ? prior.pending : null;
      const pending: PendingTransportResponse = Object.freeze({ kind: "PENDING_RESPONSE" as const, rawText: f.rawText, stopReason: f.stopReason as string | null, model: f.model as string | null });
      pendings.set(pending, Object.freeze({ claim: c.claim, request: c.request, usage, providerRequestId: rid, httpStatus: hs, sig }) as PendingRecord);
      byClaim.set(c.claim, { sig, outcome: null, pending, verdict: null });
      return pending;
    },
  };
  return Object.freeze(minter);
}

const minterTaken = new Set<CapabilityHolder>();
const MINTER_OWNER = /\/modules\/claudeTransport\/authorizedClaudeTransport\.(?:ts|js|mjs|cjs)$/;
/**
 * The ONLY way to obtain the outcome minter. Granted by caller identity (R3-4C.4C.1): the authorized transport module (taken at its module
 * load) or an offline test file; any other caller is refused WITHOUT consuming anything, and each holder class can take once.
 */
export function takeOutcomeMinter(): OutcomeMinter {
  return grantOnce("the outcome minter", holderOfCaller(MINTER_OWNER), minterTaken, buildMinter);
}

/**
 * R3-4C.5B (Decision B). The smallest read-only usage seam for response processing. It returns a DETACHED, FROZEN copy of the four
 * validated token counts of a genuine pending response, or null for anything else (a forged, copied or unknown object, a missing or
 * invalid count). It exposes no registry, evidence, claim, request or capability, and the snapshot is NEVER trusted settlement
 * evidence: `settleAttempt` accepts only sealed evidence and rejects any raw usage field (D-C4.21).
 */
export interface PendingResponseUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheCreationInputTokens: number;
  readonly cacheReadInputTokens: number;
}
export function pendingResponseUsage(pending: unknown): PendingResponseUsage | null {
  if (typeof pending !== "object" || pending === null) return null;
  const rec = pendings.get(pending);
  if (!rec) return null;
  const u = rec.usage;
  if (typeof u !== "object" || u === null || Array.isArray(u)) return null;
  const r = u as Record<string, unknown>;
  const n = (v: unknown): number | null => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null);
  const i = n(r.input_tokens), o = n(r.output_tokens), cw = n(r.cache_creation_input_tokens ?? 0), cr = n(r.cache_read_input_tokens ?? 0);
  if (i === null || o === null || cw === null || cr === null) return null;
  return Object.freeze({ inputTokens: i, outputTokens: o, cacheCreationInputTokens: cw, cacheReadInputTokens: cr });
}

/**
 * Applies the PLATFORM's schema verdict to a genuine pending response. The first verdict fixes: an identical repeat returns the same
 * outcome, a conflicting one returns null. Only a pending response created by the minter can be resolved.
 */
export function resolvePendingResponse(pending: unknown, verdict: unknown): SealedTransportOutcome | null {
  return resolveInternal(pending, verdict, undefined);
}

/**
 * R3-4C.5B.4. ACCEPTED resolution that is TENTATIVE for ONE publication execution (the atomic publication path). It settles exactly like an ordinary
 * ACCEPTED resolution; the only difference is that a rollback witness for the SAME execution can supersede it once (see `supersedeTentativeAfterRollback`).
 */
export function resolvePendingResponseTentatively(pending: unknown, execution: PublicationExecution): SealedTransportOutcome | null {
  return resolveInternal(pending, "ACCEPTED", execution);
}

function resolveInternal(pending: unknown, verdict: unknown, tentative: PublicationExecution | undefined): SealedTransportOutcome | null {
  if (typeof pending !== "object" || pending === null) return null;
  const rec = pendings.get(pending);
  if (!rec || (verdict !== "ACCEPTED" && verdict !== "REJECTED")) return null;
  const entry = byClaim.get(rec.claim);
  if (!entry || entry.sig !== rec.sig) return null;
  if (entry.outcome) return entry.verdict === verdict ? entry.outcome : null;
  const claimState = genuineClaimState(rec.claim);
  if (claimState !== "INVOKED") return null;
  const evidence = registrar({
    claim: rec.claim,
    settlement: verdict === "ACCEPTED" ? "COMPLETED_KNOWN_COST" : "FAILED_KNOWN_COST",
    usage: rec.usage,
    ...(verdict === "REJECTED" ? { errorCategory: "response-rejected" } : {}),
    ...(rec.httpStatus !== undefined ? { httpStatus: rec.httpStatus } : {}),
    ...(rec.providerRequestId !== undefined ? { providerRequestId: rec.providerRequestId } : {}),
    ...(tentative && verdict === "ACCEPTED" ? { tentative } : {}),
  });
  const sealed: SealedTransportOutcome = Object.freeze({ kind: evidence ? ("RESPONSE" as const) : ("AMBIGUOUS" as const) });
  outcomes.set(
    sealed,
    evidence
      ? { kind: "RESPONSE", claim: rec.claim, request: rec.request, usage: rec.usage, providerRequestId: rec.providerRequestId, httpStatus: rec.httpStatus, verdict, evidence, command: null }
      : { kind: "AMBIGUOUS", claim: rec.claim, request: rec.request, errorCategory: "evidence-invalid", ...(rec.httpStatus !== undefined ? { httpStatus: rec.httpStatus } : {}), command: null },
  );
  entry.outcome = sealed;
  entry.verdict = verdict;
  if (evidence && tentative && verdict === "ACCEPTED") entry.tentative = true;
  return sealed;
}

/**
 * R3-4C.5B.4. One-time, rollback-bound supersession: the TENTATIVE ACCEPTED outcome of this pending response becomes the genuine REJECTED outcome (same
 * claim, same sealed usage, request id and status), but ONLY against a genuine unconsumed rollback witness bound to the same attempt, job, authorization
 * fingerprint, publication execution and ownership epoch. Anything else returns null and changes nothing. Never available after `finalizeTentativeCommit`.
 */
export function supersedeTentativeAfterRollback(pending: unknown, witness: unknown): SealedTransportOutcome | null {
  if (typeof pending !== "object" || pending === null) return null;
  const prec = pendings.get(pending);
  if (!prec) return null;
  const entry = byClaim.get(prec.claim);
  if (!entry || entry.sig !== prec.sig || entry.verdict !== "ACCEPTED" || entry.tentative !== true || !entry.outcome) return null;
  const old = outcomes.get(entry.outcome);
  if (!old || old.kind !== "RESPONSE" || !old.evidence) return null;
  const evidence = supersessor.supersede(old.evidence, witness);
  if (!evidence) return null;
  const sealed: SealedTransportOutcome = Object.freeze({ kind: "RESPONSE" as const });
  outcomes.set(sealed, { kind: "RESPONSE", claim: prec.claim, request: prec.request, usage: prec.usage, providerRequestId: prec.providerRequestId, httpStatus: prec.httpStatus, verdict: "REJECTED", evidence, command: null });
  entry.outcome = sealed;
  entry.verdict = "REJECTED";
  entry.tentative = false;
  return sealed;
}

/** After a CONFIRMED commit of the publication transaction: the ACCEPTED evidence is final and can never be superseded. */
export function finalizeTentativeCommit(pending: unknown): boolean {
  if (typeof pending !== "object" || pending === null) return false;
  const prec = pendings.get(pending);
  const entry = prec ? byClaim.get(prec.claim) : undefined;
  if (!entry || entry.verdict !== "ACCEPTED" || entry.tentative !== true || !entry.outcome) return false;
  const old = outcomes.get(entry.outcome);
  if (!old || !old.evidence || !supersessor.finalizeCommitted(old.evidence)) return false;
  entry.tentative = false;
  return true;
}

export type OutcomeMapping = { ok: true; command: Readonly<FirstSettlementInput> } | { ok: false; reason: "not-sealed" | "evidence-changed" };

/** Maps a genuine sealed outcome to a frozen first-settlement command (identical result on every call). Fabricated -> no command. */
export function mapOutcomeToSettlement(outcome: unknown): OutcomeMapping {
  if (typeof outcome !== "object" || outcome === null) return { ok: false, reason: "not-sealed" };
  const rec = outcomes.get(outcome);
  if (!rec) return { ok: false, reason: "not-sealed" };
  if (rec.command) return { ok: true, command: rec.command };
  const want = rec.kind === "NOT_SENT" ? "ABANDONED" : "INVOKED";
  if (genuineClaimState(rec.claim) !== want || !genuineClaimBinding(rec.claim)) return { ok: false, reason: "evidence-changed" };
  let command: FirstSettlementInput;
  switch (rec.kind) {
    case "NOT_SENT":
      command = { outcome: "PROVEN_NOT_SENT", claim: rec.claim };
      break;
    case "AMBIGUOUS":
      command = { outcome: "UNKNOWN_COST", claim: rec.claim, ...(rec.errorCategory !== undefined ? { errorCategory: rec.errorCategory } : {}), ...(rec.httpStatus !== undefined ? { httpStatus: rec.httpStatus } : {}) };
      break;
    case "FAILED":
      if (!rec.evidence) return { ok: false, reason: "evidence-changed" };
      command = { outcome: "FAILED_KNOWN_COST", claim: rec.claim, evidence: rec.evidence };
      break;
    case "RESPONSE":
      if (!rec.evidence) return { ok: false, reason: "evidence-changed" };
      command = { outcome: rec.verdict === "ACCEPTED" ? "COMPLETED_KNOWN_COST" : "FAILED_KNOWN_COST", claim: rec.claim, evidence: rec.evidence };
      break;
  }
  const frozen = Object.freeze(command);
  rec.command = frozen;
  return { ok: true, command: frozen };
}
