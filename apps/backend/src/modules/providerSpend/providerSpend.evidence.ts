import { types } from "node:util";
import {
  type FrozenTokenPricing,
  type PricedUsage,
  PG_BIGINT_MAX,
  priceUsageWithFrozenPricing,
} from "./providerSpend.pricing";
import { type CapabilityHolder, grantOnce, holderOfCaller } from "./providerSpend.capability";

/**
 * A4-R3-4C.2. Outcome metadata validation and the evidence standards for settlement and reconciliation. PURE.
 *
 * Costs are NEVER accepted from an arbitrary caller for a normal settlement: the service prices REPORTED USAGE from the
 * attempt's own FROZEN pricing snapshot (D-C2.1), never from the current price table. Missing or malformed usage
 * is not zero: it fails validation, and the caller must record UNKNOWN_COST instead.
 *
 * "Proven not sent" is deliberately narrow. A timeout, a missing response or an ambiguous transport error proves NOTHING.
 * The only automatic evidence is a genuine ABANDONED claim (obtained from the ticket issued by acquisition for exactly this
 * attempt): the failure happened before the provider client call began. Evidence is in-memory only, so after a crash there is
 * none and the attempt becomes UNKNOWN_COST. From UNKNOWN_COST only a
 * manual administrative reconciliation may prove it.
 */
const REQUEST_ID_RE = /^[A-Za-z0-9_.-]{1,128}$/;
const ERROR_CATEGORY_RE = /^[a-z][a-z0-9-]{0,39}$/;
/** A request id can never legitimately look like a credential. Cheap guard against a secret ending up in a stored field. */
const SECRET_LIKE_RE = /^(sk[-_]|bearer|authorization|api[-_]?key|token)/i;

/**
 * Ticket and claim (A4-R3-4C.4B). A ticket is bound to the exact attempt id, job id and immutable authorization fingerprint of the
 * committed acquisition that issued it. Lifecycle of the evidence (one-way, never reset):
 *
 *   ISSUED --claim()--> CLAIMED --markInvoked()--> INVOKED      (terminal)
 *                          \--abandon()--------> ABANDONED     (terminal)
 *
 * Only ONE successful `claim()` can ever exist per ticket. Only the returned claim capability can mark invocation or abandon, so a
 * raw ticket can no longer assert "invoked" (the old `markTransportInvoked` bypass is removed) and a rejected, duplicate or
 * mismatched claim attempt mutates nothing (no poison-on-misuse: the legitimate owner is never blocked by a failed caller).
 * Trusted state lives in module-private WeakMaps keyed by the frozen instances: a structurally similar, copied or proxied object
 * is not registered and is rejected by every consumer.
 *
 * LIMITS (stated, not hidden): this is an IN-PROCESS honour mechanism. It does not prove that a network request was or was not
 * transmitted. After a crash there is no evidence and the attempt becomes UNKNOWN_COST. the ticket issuer is a take-once capability granted by caller identity (see
 * providerSpend.capability.ts): only the spend service may hold it after a COMMITTED acquisition. Known-cost settlement additionally needs SEALED
 * evidence created by the transport's private registrar (R3-4C.4C.1), so usage cannot be fabricated next to a genuine claim.
 */
export type TicketEvidenceState = "ISSUED" | "CLAIMED" | "INVOKED" | "ABANDONED";
export interface TicketBinding {
  attemptId: string;
  jobId: string;
  authorizationFingerprint: string;
}
export interface ProviderSendTicket {
  readonly attemptId: string;
  readonly jobId: string;
  readonly authorizationFingerprint: string;
  readonly state: TicketEvidenceState;
  /** True only once the single claim has declared that provider I/O is about to begin. Never reset. */
  readonly transportInvoked: boolean;
  /**
   * Synchronous, atomic, single-use. Returns the claim capability iff this is a genuine ISSUED ticket and `expected` equals its
   * attempt id, job id and authorization fingerprint. Otherwise returns null and changes NOTHING.
   */
  claim(expected: TicketBinding): TicketClaim | null;
}
export interface TicketClaim {
  readonly attemptId: string;
  readonly jobId: string;
  readonly authorizationFingerprint: string;
  readonly state: "CLAIMED" | "INVOKED" | "ABANDONED";
  /** MUST be called immediately BEFORE any provider I/O. CLAIMED -> INVOKED. Throws TicketClaimStateError otherwise. */
  markInvoked(): void;
  /** Pre-invocation failure: CLAIMED -> ABANDONED (proof nothing was sent). Throws TicketClaimStateError otherwise. */
  abandon(): void;
}
export class TicketClaimStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TicketClaimStateError";
  }
}
/** The authorization window facts the SERVICE committed with the attempt (DB clock) plus this process's receipt instants. */
export interface TicketAuthorizationTiming {
  /** UTC `YYYY-MM-DDTHH:MM:SS.mmm` from the committed attempt row. */
  sendAuthorizedAt: string;
  inFlightUntil: string;
}
export interface TicketReceipt {
  /** `Date.now()` at the instant the committed acquisition was received. */
  wallMs: number;
  /** A monotonic reading (`performance.now()`) taken at the same instant. */
  monoMs: number;
}
export interface GenuineTicketAuthorization extends TicketBinding {
  readonly sendAuthorizedAt: string;
  readonly inFlightUntil: string;
  readonly receivedWallMs: number;
  readonly receivedMonoMs: number;
}

// ---- capability construction (R3-4C.4C, D1) ---------------------------------------------------------------------------------
// There is NO class and NO usable constructor: instances are created only by the private factories below, from prototypes that are
// null-prototype, frozen and carry no `constructor` property. `Object.getPrototypeOf(x).constructor` is undefined, `Reflect.construct`
// has nothing to construct, and an `Object.create(proto)` clone is simply not registered. Trusted state lives in module-private WeakMaps.
interface TicketRecord extends TicketBinding {
  state: TicketEvidenceState;
  sendAuthorizedAt: string;
  inFlightUntil: string;
  receivedWallMs: number;
  receivedMonoMs: number;
}
interface ClaimRecord extends TicketBinding {
  state: "CLAIMED" | "INVOKED" | "ABANDONED";
  ticket: TicketRecord;
}
const ticketRecords = new WeakMap<object, TicketRecord>();
const claimRecords = new WeakMap<object, ClaimRecord>();

function claimRecordOf(self: unknown): ClaimRecord {
  const r = typeof self === "object" && self !== null ? claimRecords.get(self) : undefined;
  if (!r) throw new TicketClaimStateError("not a genuine claim");
  return r;
}
function ticketRecordOf(self: unknown): TicketRecord {
  const r = typeof self === "object" && self !== null ? ticketRecords.get(self) : undefined;
  if (!r) throw new TypeError("not a genuine ticket");
  return r;
}
const CLAIM_PROTO: object = Object.freeze(
  Object.setPrototypeOf(
    Object.defineProperties(
      {},
      {
        attemptId: { get(this: unknown) { return claimRecordOf(this).attemptId; }, enumerable: true },
        jobId: { get(this: unknown) { return claimRecordOf(this).jobId; }, enumerable: true },
        authorizationFingerprint: { get(this: unknown) { return claimRecordOf(this).authorizationFingerprint; }, enumerable: true },
        state: { get(this: unknown) { return claimRecordOf(this).state; }, enumerable: true },
        markInvoked: {
          value(this: unknown): void {
            const r = claimRecordOf(this);
            if (r.state !== "CLAIMED") throw new TicketClaimStateError(`cannot mark invoked from ${r.state}`);
            r.state = "INVOKED";
            r.ticket.state = "INVOKED";
          },
        },
        abandon: {
          value(this: unknown): void {
            const r = claimRecordOf(this);
            if (r.state !== "CLAIMED") throw new TicketClaimStateError(`cannot abandon from ${r.state}`);
            r.state = "ABANDONED";
            r.ticket.state = "ABANDONED";
          },
        },
      },
    ),
    null,
  ),
);
function makeClaim(rec: ClaimRecord): TicketClaim {
  const c = Object.create(CLAIM_PROTO) as TicketClaim;
  claimRecords.set(c, rec);
  return Object.freeze(c);
}
const TICKET_PROTO: object = Object.freeze(
  Object.setPrototypeOf(
    Object.defineProperties(
      {},
      {
        attemptId: { get(this: unknown) { return ticketRecordOf(this).attemptId; }, enumerable: true },
        jobId: { get(this: unknown) { return ticketRecordOf(this).jobId; }, enumerable: true },
        authorizationFingerprint: { get(this: unknown) { return ticketRecordOf(this).authorizationFingerprint; }, enumerable: true },
        state: { get(this: unknown) { return ticketRecordOf(this).state; }, enumerable: true },
        transportInvoked: { get(this: unknown) { return ticketRecordOf(this).state === "INVOKED"; }, enumerable: true },
        claim: {
          value(this: unknown, expected: TicketBinding): TicketClaim | null {
            const r = typeof this === "object" && this !== null ? ticketRecords.get(this) : undefined;
            if (!r || r.state !== "ISSUED") return null;
            if (!expected || typeof expected !== "object") return null;
            // each field is read exactly once
            const a = expected.attemptId, j = expected.jobId, f = expected.authorizationFingerprint;
            if (a !== r.attemptId || j !== r.jobId || f !== r.authorizationFingerprint) return null;
            r.state = "CLAIMED";
            return makeClaim({ attemptId: r.attemptId, jobId: r.jobId, authorizationFingerprint: r.authorizationFingerprint, state: "CLAIMED", ticket: r });
          },
        },
      },
    ),
    null,
  ),
);
const HEX64 = /^[0-9a-f]{64}$/;
const UTC_TEXT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}$/;
function issueTicket(b: TicketBinding, timing: TicketAuthorizationTiming, receipt?: TicketReceipt): ProviderSendTicket {
  if (!b || typeof b.attemptId !== "string" || b.attemptId.length === 0 || typeof b.jobId !== "string" || b.jobId.length === 0 || typeof b.authorizationFingerprint !== "string" || !HEX64.test(b.authorizationFingerprint))
    throw new RangeError("invalid ticket binding");
  if (!timing || typeof timing.sendAuthorizedAt !== "string" || !UTC_TEXT.test(timing.sendAuthorizedAt) || typeof timing.inFlightUntil !== "string" || !UTC_TEXT.test(timing.inFlightUntil))
    throw new RangeError("invalid ticket authorization timing");
  const t = Object.create(TICKET_PROTO) as ProviderSendTicket;
  ticketRecords.set(t, {
    attemptId: b.attemptId,
    jobId: b.jobId,
    authorizationFingerprint: b.authorizationFingerprint,
    state: "ISSUED",
    sendAuthorizedAt: timing.sendAuthorizedAt,
    inFlightUntil: timing.inFlightUntil,
    receivedWallMs: receipt ? receipt.wallMs : Date.now(),
    receivedMonoMs: receipt ? receipt.monoMs : performance.now(),
  });
  return Object.freeze(t);
}
export type ProviderSendTicketIssuer = (b: TicketBinding, timing: TicketAuthorizationTiming, receipt?: TicketReceipt) => ProviderSendTicket;
const issuerTaken = new Set<CapabilityHolder>();
const ISSUER_OWNER = /\/modules\/providerSpend\/providerSpend\.service\.(?:ts|js|mjs|cjs)$/;
/**
 * The ONLY way to obtain the ticket issuer. Ownership is checked by caller identity (R3-4C.4C.1): only the spend service module (or an
 * offline test file) is granted it; any other caller is refused WITHOUT consuming anything, so an unrelated module can neither acquire it
 * nor deny it to the service. Each holder class can take once. There is no exported `issue...` function.
 * LIMIT: an in-process boundary against ordinary application code, not protection against hostile code in the process.
 */
export function takeProviderSendTicketIssuer(): ProviderSendTicketIssuer {
  return grantOnce("the provider send ticket issuer", holderOfCaller(ISSUER_OWNER), issuerTaken, () => issueTicket);
}
/** True only for a ticket this module issued whose attempt id, job id and authorization fingerprint ALL equal `b`. */
export function isIssuedTicketFor(t: unknown, b: TicketBinding): t is ProviderSendTicket {
  if (typeof t !== "object" || t === null) return false;
  const st = ticketRecords.get(t);
  return !!st && st.attemptId === b.attemptId && st.jobId === b.jobId && st.authorizationFingerprint === b.authorizationFingerprint;
}
/** The registered binding of a GENUINE ticket, or null. Reads private state only; no member of the argument is executed. */
export function genuineTicketBinding(t: unknown): TicketBinding | null {
  if (typeof t !== "object" || t === null) return null;
  const r = ticketRecords.get(t);
  return r ? { attemptId: r.attemptId, jobId: r.jobId, authorizationFingerprint: r.authorizationFingerprint } : null;
}
/** Binding plus the committed authorization window and receipt instants of a GENUINE ticket, or null. */
export function genuineTicketAuthorization(t: unknown): GenuineTicketAuthorization | null {
  if (typeof t !== "object" || t === null) return null;
  const r = ticketRecords.get(t);
  return r
    ? Object.freeze({
        attemptId: r.attemptId,
        jobId: r.jobId,
        authorizationFingerprint: r.authorizationFingerprint,
        sendAuthorizedAt: r.sendAuthorizedAt,
        inFlightUntil: r.inFlightUntil,
        receivedWallMs: r.receivedWallMs,
        receivedMonoMs: r.receivedMonoMs,
      })
    : null;
}
/** True only for a genuine claim (made by Ticket.claim) in exactly `state`, bound to ALL of `b`. Public claim fields are never trusted. */
export function isTicketClaimFor(c: unknown, b: TicketBinding, state: "INVOKED" | "ABANDONED" | "CLAIMED"): c is TicketClaim {
  if (typeof c !== "object" || c === null) return false;
  const r = claimRecords.get(c);
  return !!r && r.state === state && r.attemptId === b.attemptId && r.jobId === b.jobId && r.authorizationFingerprint === b.authorizationFingerprint;
}

export interface OutcomeMetadata {
  providerRequestId: string | null;
  errorCategory: string | null;
  httpStatus: number | null;
}
export type MetadataResult = { ok: true; value: OutcomeMetadata } | { ok: false; field: string };

export function validateOutcomeMetadata(m: {
  providerRequestId?: unknown;
  errorCategory?: unknown;
  httpStatus?: unknown;
}): MetadataResult {
  const id = m.providerRequestId ?? null;
  if (id !== null && (typeof id !== "string" || !REQUEST_ID_RE.test(id) || SECRET_LIKE_RE.test(id)))
    return { ok: false, field: "providerRequestId" };
  const cat = m.errorCategory ?? null;
  if (cat !== null && (typeof cat !== "string" || !ERROR_CATEGORY_RE.test(cat))) return { ok: false, field: "errorCategory" };
  const st = m.httpStatus ?? null;
  if (st !== null && (typeof st !== "number" || !Number.isInteger(st) || st < 100 || st > 599))
    return { ok: false, field: "httpStatus" };
  return { ok: true, value: { providerRequestId: id as string | null, errorCategory: cat as string | null, httpStatus: st as number | null } };
}

export type { PricedUsage } from "./providerSpend.pricing";

// ---- sealed known-cost evidence (R3-4C.4C.1) -----------------------------------------------------------------------------------
// The registry lives HERE (SDK-free, next to the claim registries the service already reads) so the financial service can validate
// evidence without importing the Claude transport. Only a take-once REGISTRAR (owned by the transport's outcome module; offline tests
// have their own) can create evidence; the service holds only the read side (`genuineKnownCostEvidence`).
export type KnownCostSettlement = "COMPLETED_KNOWN_COST" | "FAILED_KNOWN_COST";
export interface SealedKnownCostEvidence {
  /** Informational only. The service trusts the private record, never this field. */
  readonly kind: "SEALED_KNOWN_COST_EVIDENCE";
}
export interface SealedKnownCostRecord {
  readonly claim: TicketClaim;
  readonly settlement: KnownCostSettlement;
  readonly usage: Readonly<Record<string, unknown>>;
  readonly providerRequestId: string | null;
  readonly httpStatus: number | null;
  readonly errorCategory: string | null;
}
export interface SealedEvidenceInput {
  claim: TicketClaim;
  settlement: KnownCostSettlement;
  usage: unknown;
  providerRequestId?: string;
  httpStatus?: number;
  /** Required for FAILED_KNOWN_COST, forbidden for COMPLETED_KNOWN_COST. */
  errorCategory?: string;
  /**
   * R3-4C.5B.4. Marks COMPLETED_KNOWN_COST evidence as TENTATIVE for ONE publication execution (atomic publication path only). Forbidden for
   * FAILED_KNOWN_COST. Tentative evidence settles exactly like ordinary evidence; the ONLY difference is that, until it is finalized as committed, a
   * rollback witness minted for the same execution can supersede it ONCE with REJECTED evidence (see `takeEvidenceSupersessor`).
   */
  tentative?: PublicationExecution;
}
/** The immutable identity of one publication execution: a random execution id plus the ownership epoch (worker id and claim time) it ran under. */
export interface PublicationExecution {
  executionId: string;
  workerId: string;
  claimedAtMs: number;
}
export type SealedEvidenceRegistrar = (input: SealedEvidenceInput) => SealedKnownCostEvidence | null;

const sealedRecords = new WeakMap<object, SealedKnownCostRecord>();
const sealedByClaim = new WeakMap<object, { evidence: SealedKnownCostEvidence; sig: string }>();
/** R3-4C.5B.4: lifecycle of TENTATIVE ACCEPTED evidence. TENTATIVE -> COMMITTED (final, never superseded) | SUPERSEDED (never a settlement authority again). */
type TentativeStatus = "TENTATIVE" | "COMMITTED" | "SUPERSEDED";
const tentativeState = new WeakMap<object, { execution: PublicationExecution; status: TentativeStatus }>();
function readPublicationExecution(v: unknown): PublicationExecution | null {
  const f = ownPlainFields(v, ["executionId", "workerId", "claimedAtMs"]);
  if (!f) return null;
  if (typeof f.executionId !== "string" || f.executionId.length < 8 || f.executionId.length > 64) return null;
  if (typeof f.workerId !== "string" || f.workerId.length === 0 || f.workerId.length > 256) return null;
  if (typeof f.claimedAtMs !== "number" || !Number.isSafeInteger(f.claimedAtMs) || f.claimedAtMs <= 0) return null;
  return Object.freeze({ executionId: f.executionId, workerId: f.workerId, claimedAtMs: f.claimedAtMs });
}

function ownPlainFields(input: unknown, allowed: readonly string[]): Record<string, unknown> | null {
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
/** Deep, frozen copy of plain JSON data only (data properties, no accessors/proxies/symbols), bounded. Throws on anything else. */
function copyPlainJson(v: unknown, depth: number, budget: { n: number }): unknown {
  if (++budget.n > 64 || depth > 4) throw new RangeError("usage too large");
  if (v === null || typeof v === "boolean" || typeof v === "string") return v;
  if (typeof v === "number") {
    if (!Number.isFinite(v)) throw new RangeError("non-finite");
    return v;
  }
  if (typeof v !== "object" || Array.isArray(v) || types.isProxy(v)) throw new RangeError("unsupported usage value");
  const proto = Object.getPrototypeOf(v);
  if (proto !== Object.prototype && proto !== null) throw new RangeError("unsupported prototype");
  const out: Record<string, unknown> = Object.create(null);
  for (const k of Reflect.ownKeys(v)) {
    if (typeof k === "symbol") throw new RangeError("symbol key");
    const d = Object.getOwnPropertyDescriptor(v, k);
    if (!d || !("value" in d) || !d.enumerable) throw new RangeError("accessor");
    if (d.value === undefined) continue; // an explicitly undefined member is identical to an absent one
    out[k] = copyPlainJson(d.value, depth + 1, budget);
  }
  return Object.freeze(out);
}

function buildRegistrar(): SealedEvidenceRegistrar {
  return (input) => {
    const f = ownPlainFields(input, ["claim", "settlement", "usage", "providerRequestId", "httpStatus", "errorCategory", "tentative"]);
    if (!f) return null;
    const settlement = f.settlement;
    if (settlement !== "COMPLETED_KNOWN_COST" && settlement !== "FAILED_KNOWN_COST") return null;
    if (genuineClaimState(f.claim) !== "INVOKED" || !genuineClaimBinding(f.claim)) return null; // evidence needs a genuine INVOKED claim
    if (settlement === "COMPLETED_KNOWN_COST" ? f.errorCategory !== undefined : typeof f.errorCategory !== "string") return null;
    const m = validateOutcomeMetadata({ providerRequestId: f.providerRequestId, errorCategory: f.errorCategory, httpStatus: f.httpStatus });
    if (!m.ok) return null;
    let tentative: PublicationExecution | null = null;
    if (f.tentative !== undefined) {
      if (settlement !== "COMPLETED_KNOWN_COST") return null; // only ACCEPTED evidence can be tentative
      tentative = readPublicationExecution(f.tentative);
      if (!tentative) return null;
    }
    let usage: Readonly<Record<string, unknown>>;
    try {
      const copy = copyPlainJson(f.usage, 0, { n: 0 });
      if (typeof copy !== "object" || copy === null) return null;
      usage = copy as Readonly<Record<string, unknown>>;
    } catch {
      return null;
    }
    const sig = JSON.stringify([settlement, usage, m.value.providerRequestId, m.value.httpStatus, m.value.errorCategory]); // tentativeness is NOT part of the identity of the evidence
    const claim = f.claim as TicketClaim;
    const prior = sealedByClaim.get(claim);
    if (prior) return prior.sig === sig ? prior.evidence : null; // first evidence per claim fixes; identical repeat is safe; conflicting rejected
    const evidence: SealedKnownCostEvidence = Object.freeze({ kind: "SEALED_KNOWN_COST_EVIDENCE" as const });
    sealedRecords.set(
      evidence,
      Object.freeze({ claim, settlement, usage, providerRequestId: m.value.providerRequestId, httpStatus: m.value.httpStatus, errorCategory: m.value.errorCategory }),
    );
    sealedByClaim.set(claim, { evidence, sig });
    if (tentative) tentativeState.set(evidence, { execution: tentative, status: "TENTATIVE" });
    return evidence;
  };
}
const registrarTaken = new Set<CapabilityHolder>();
const REGISTRAR_OWNER = /\/modules\/claudeTransport\/claudeTransportOutcome\.(?:ts|js|mjs|cjs)$/;
/** The only way to create sealed known-cost evidence. Granted by caller identity: the transport's outcome module, or an offline test file. */
export function takeSealedEvidenceRegistrar(): SealedEvidenceRegistrar {
  return grantOnce("the sealed evidence registrar", holderOfCaller(REGISTRAR_OWNER), registrarTaken, buildRegistrar);
}
/**
 * The private record of GENUINE known-cost evidence whose claim is a genuine INVOKED claim bound to ALL of `b`, else null. Reads private
 * state only; no member of the argument is executed. Copies, proxies, fabricated objects and evidence of another attempt, claim or
 * authorization fingerprint all yield null.
 */
export function genuineKnownCostEvidence(e: unknown, b: TicketBinding): SealedKnownCostRecord | null {
  if (typeof e !== "object" || e === null) return null;
  const r = sealedRecords.get(e);
  if (tentativeState.get(e)?.status === "SUPERSEDED") return null; // superseded ACCEPTED evidence can never authorize a settlement
  return r && isTicketClaimFor(r.claim, b, "INVOKED") ? r : null;
}

// ---- rollback-bound supersession (R3-4C.5B.4) -----------------------------------------------------------------------------------
// Narrow, one-way lifecycle for the atomic publication path ONLY. There is NO general verdict-mutation API:
//   * TENTATIVE evidence exists only when the registrar (held by the transport outcome module) was given a publication execution;
//   * a ROLLBACK WITNESS can be minted only by the take-once witness minter (held by the publication finalizer), bound to the attempt, job,
//     authorization fingerprint, publication execution id and ownership epoch; it is an opaque private-registry capability, consumed at most once;
//   * the supersessor (held by the transport outcome module) turns TENTATIVE ACCEPTED evidence of the SAME claim into REJECTED evidence with the SAME
//     usage, request id and status, exactly once, and only against a matching unconsumed witness. COMMITTED evidence is never superseded.
// Process-local capability protection is NOT a security boundary against hostile code already running in this process.
export interface RollbackWitnessBinding extends TicketBinding, PublicationExecution {}
export interface RollbackWitness {
  readonly kind: "ROLLBACK_WITNESS";
}
export type RollbackWitnessMinter = (b: RollbackWitnessBinding) => RollbackWitness | null;
export interface EvidenceSupersessor {
  /** One-time, rollback-bound: tentative ACCEPTED evidence -> REJECTED evidence of the same claim. Any mismatch returns null and consumes NOTHING. */
  supersede(accepted: unknown, witness: unknown): SealedKnownCostEvidence | null;
  /** After a CONFIRMED commit: the tentative evidence becomes final and can never be superseded. */
  finalizeCommitted(accepted: unknown): boolean;
}
const witnessRecords = new WeakMap<object, { binding: Readonly<RollbackWitnessBinding>; consumed: boolean }>();
function buildWitnessMinter(): RollbackWitnessMinter {
  return (b) => {
    const f = ownPlainFields(b, ["attemptId", "jobId", "authorizationFingerprint", "executionId", "workerId", "claimedAtMs"]);
    if (!f) return null;
    const exec = readPublicationExecution({ executionId: f.executionId, workerId: f.workerId, claimedAtMs: f.claimedAtMs });
    if (!exec || typeof f.attemptId !== "string" || f.attemptId.length === 0 || typeof f.jobId !== "string" || f.jobId.length === 0) return null;
    if (typeof f.authorizationFingerprint !== "string" || !HEX64.test(f.authorizationFingerprint)) return null;
    const witness: RollbackWitness = Object.freeze({ kind: "ROLLBACK_WITNESS" as const });
    witnessRecords.set(witness, { binding: Object.freeze({ attemptId: f.attemptId, jobId: f.jobId, authorizationFingerprint: f.authorizationFingerprint, ...exec }), consumed: false });
    return witness;
  };
}
function buildSupersessor(): EvidenceSupersessor {
  return Object.freeze({
    supersede(accepted: unknown, witness: unknown): SealedKnownCostEvidence | null {
      if (typeof accepted !== "object" || accepted === null || typeof witness !== "object" || witness === null) return null;
      const rec = sealedRecords.get(accepted);
      const st = tentativeState.get(accepted);
      const w = witnessRecords.get(witness);
      if (!rec || !st || !w || w.consumed || st.status !== "TENTATIVE" || rec.settlement !== "COMPLETED_KNOWN_COST") return null;
      const bind = genuineClaimBinding(rec.claim);
      if (!bind || genuineClaimState(rec.claim) !== "INVOKED") return null;
      const wb = w.binding;
      if (wb.attemptId !== bind.attemptId || wb.jobId !== bind.jobId || wb.authorizationFingerprint !== bind.authorizationFingerprint) return null;
      if (wb.executionId !== st.execution.executionId || wb.workerId !== st.execution.workerId || wb.claimedAtMs !== st.execution.claimedAtMs) return null;
      w.consumed = true; // consumed BEFORE anything else: a witness can authorize at most one supersession
      st.status = "SUPERSEDED";
      const record: SealedKnownCostRecord = Object.freeze({
        claim: rec.claim,
        settlement: "FAILED_KNOWN_COST" as const,
        usage: rec.usage, // the ORIGINAL sealed usage: it cannot be replaced
        providerRequestId: rec.providerRequestId,
        httpStatus: rec.httpStatus,
        errorCategory: "response-rejected",
      });
      const evidence: SealedKnownCostEvidence = Object.freeze({ kind: "SEALED_KNOWN_COST_EVIDENCE" as const });
      sealedRecords.set(evidence, record);
      sealedByClaim.set(rec.claim, { evidence, sig: JSON.stringify(["FAILED_KNOWN_COST", rec.usage, rec.providerRequestId, rec.httpStatus, "response-rejected"]) });
      return evidence;
    },
    finalizeCommitted(accepted: unknown): boolean {
      if (typeof accepted !== "object" || accepted === null) return false;
      const st = tentativeState.get(accepted);
      if (!st || st.status === "SUPERSEDED") return false;
      st.status = "COMMITTED";
      return true;
    },
  });
}
const witnessMinterTaken = new Set<CapabilityHolder>();
const WITNESS_OWNER = /\/modules\/generation\/slidePlanPublicationFinalizer\.(?:ts|js|mjs|cjs)$/;
/** The only way to mint a rollback witness. Granted by caller identity: the publication finalizer, or an offline test file. Take-once per holder class. */
export function takeRollbackWitnessMinter(): RollbackWitnessMinter {
  return grantOnce("the rollback witness minter", holderOfCaller(WITNESS_OWNER), witnessMinterTaken, buildWitnessMinter);
}
const supersessorTaken = new Set<CapabilityHolder>();
/** The only way to supersede tentative evidence. Granted by caller identity: the transport outcome module (as the registrar), or an offline test file. */
export function takeEvidenceSupersessor(): EvidenceSupersessor {
  return grantOnce("the evidence supersessor", holderOfCaller(REGISTRAR_OWNER), supersessorTaken, buildSupersessor);
}

// ---- settlement inputs ---------------------------------------------------------------------------------------------

/** First settlement of an attempt that is still SEND_AUTHORIZED. */
export type FirstSettlementInput =
  | {
      outcome: "COMPLETED_KNOWN_COST" | "FAILED_KNOWN_COST";
      /** A genuine INVOKED claim for this attempt (R3-4C.4B). It must be the SAME claim the evidence is bound to. */
      claim: TicketClaim;
      /**
       * R3-4C.4C.1: sealed provider evidence minted inside the authorized transport. Provider-reported usage, request id, HTTP status and
       * error category are read from the evidence's PRIVATE record; the caller cannot supply or override them (a raw `usage`,
       * `providerRequestId`, `httpStatus` or `errorCategory` next to known-cost evidence is rejected). The service still prices the usage itself.
       */
      evidence: SealedKnownCostEvidence;
    }
  | { outcome: "UNKNOWN_COST"; /** A genuine INVOKED claim. */ claim: TicketClaim; errorCategory?: string; httpStatus?: number }
  | { outcome: "PROVEN_NOT_SENT"; /** A genuine ABANDONED claim. */ claim: TicketClaim };

/** Resolution of an attempt that is UNKNOWN_COST. */
export type ReconciliationInput =
  | {
      source: "TRUSTED_LATE_RESPONSE";
      outcome: "COMPLETED_KNOWN_COST" | "FAILED_KNOWN_COST";
      /** The late provider response must be received by the process that holds this attempt's INVOKED claim. */
      claim: TicketClaim;
      usage: unknown;
      /** REQUIRED: a late response is trusted only with the provider's own request id. */
      providerRequestId: string;
      httpStatus?: number;
      errorCategory?: string;
    }
  | {
      source: "MANUAL_ADMIN";
      outcome: "COMPLETED_KNOWN_COST" | "FAILED_KNOWN_COST" | "PROVEN_NOT_SENT";
      /** Authenticated administrator identity (attribution). 1-128 characters. */
      reconciledBy: string;
      /** Why the administrator is certain (for example the provider console record). 1-500 characters. */
      reason: string;
      /** The cost the administrator established. Required for the two known-cost outcomes; must be absent for PROVEN_NOT_SENT. */
      actualCostMicroUsd?: bigint;
      providerRequestId?: string;
      httpStatus?: number;
      errorCategory?: string;
    };

export interface NormalizedSettlement {
  to: "COMPLETED_KNOWN_COST" | "FAILED_KNOWN_COST" | "UNKNOWN_COST" | "PROVEN_NOT_SENT";
  /** null only for UNKNOWN_COST. 0n is a KNOWN zero. */
  actualCostMicroUsd: bigint | null;
  usage: Omit<PricedUsage, "actualCostMicroUsd"> | null;
  metadata: OutcomeMetadata;
  reconciliation: null | { source: "TRUSTED_LATE_RESPONSE" | "MANUAL_ADMIN"; reconciledBy: string | null; reason: string | null };
}
export type NormalizeResult = { ok: true; value: NormalizedSettlement } | { ok: false; code: string; field?: string };

const NO_META: OutcomeMetadata = { providerRequestId: null, errorCategory: null, httpStatus: null };
const fail = (code: string, field?: string): NormalizeResult => ({ ok: false, code, ...(field ? { field } : {}) });

export function normalizeFirstSettlement(bind: TicketBinding, pricing: FrozenTokenPricing, input: FirstSettlementInput): NormalizeResult {
  if (!input || typeof input !== "object") return fail("INVALID_INPUT");
  if (input.outcome === "PROVEN_NOT_SENT") {
    if (isTicketClaimFor(input.claim, bind, "INVOKED")) return fail("EVIDENCE_INSUFFICIENT", "claim"); // the call may have started: not proof
    if (!isTicketClaimFor(input.claim, bind, "ABANDONED")) return fail("EVIDENCE_REQUIRED", "claim");
    return {
      ok: true,
      value: { to: "PROVEN_NOT_SENT", actualCostMicroUsd: 0n, usage: null, metadata: NO_META, reconciliation: null },
    };
  }
  if (input.outcome === "UNKNOWN_COST") {
    if (!isTicketClaimFor(input.claim, bind, "INVOKED")) return fail("EVIDENCE_REQUIRED", "claim");
    const m = validateOutcomeMetadata({ errorCategory: input.errorCategory, httpStatus: input.httpStatus });
    if (!m.ok) return fail("INVALID_METADATA", m.field);
    return { ok: true, value: { to: "UNKNOWN_COST", actualCostMicroUsd: null, usage: null, metadata: m.value, reconciliation: null } };
  }
  if (input.outcome !== "COMPLETED_KNOWN_COST" && input.outcome !== "FAILED_KNOWN_COST") return fail("INVALID_INPUT", "outcome");
  // R3-4C.4C.1: every member is read ONCE through its descriptor (an accessor is rejected without running it). Raw usage or metadata
  // next to known-cost evidence is never merged or trusted: it is refused outright.
  const read = (k: string): { present: boolean; value: unknown } | null => {
    const d = Object.getOwnPropertyDescriptor(input, k);
    if (!d) return { present: false, value: undefined };
    return "value" in d ? { present: d.value !== undefined, value: d.value } : null;
  };
  const claim = read("claim"), evidence = read("evidence");
  if (!claim || !evidence) return fail("INVALID_INPUT", "evidence");
  for (const k of ["usage", "providerRequestId", "httpStatus", "errorCategory"]) {
    const x = read(k);
    if (!x || x.present) return fail("INVALID_INPUT", k);
  }
  if (!isTicketClaimFor(claim.value, bind, "INVOKED")) return fail("EVIDENCE_REQUIRED", "claim");
  const rec = genuineKnownCostEvidence(evidence.value, bind);
  if (!rec || rec.claim !== claim.value) return fail("EVIDENCE_REQUIRED", "evidence"); // fabricated, copied, proxied, or another attempt/claim/fingerprint
  if (rec.settlement !== input.outcome) return fail("EVIDENCE_INSUFFICIENT", "evidence"); // a failure cannot be upgraded to completion (or vice versa)
  const m = validateOutcomeMetadata({ providerRequestId: rec.providerRequestId, errorCategory: rec.errorCategory, httpStatus: rec.httpStatus });
  if (!m.ok) return fail("INVALID_METADATA", m.field);
  const priced = priceUsageWithFrozenPricing(pricing, rec.usage);
  if (!priced) return fail("USAGE_INVALID", "usage"); // never treated as zero: the caller must record UNKNOWN_COST
  const { actualCostMicroUsd, ...usage } = priced;
  return { ok: true, value: { to: input.outcome, actualCostMicroUsd, usage, metadata: m.value, reconciliation: null } };
}

export function normalizeReconciliation(_bind: TicketBinding, _pricing: FrozenTokenPricing, input: ReconciliationInput): NormalizeResult {
  if (!input || typeof input !== "object") return fail("INVALID_INPUT");
  if (input.source === "TRUSTED_LATE_RESPONSE") {
    // R3-4C.4C (approved, TEMPORARY): automatic late-response reconciliation is disabled. A genuine INVOKED claim plus caller-supplied
    // usage is NOT trusted provider evidence. It stays disabled until transport-minted provider evidence and durable worker
    // ownership checks exist. Nothing is read from `input` beyond `source`; no state is touched (the caller of this pure function
    // never reaches a counter or an attempt update on a rejection). Existing code EVIDENCE_INSUFFICIENT is reused: no new public code.
    return fail("EVIDENCE_INSUFFICIENT", "source");
  }
  if (input.source === "MANUAL_ADMIN") {
    const by = typeof input.reconciledBy === "string" ? input.reconciledBy : "";
    const why = typeof input.reason === "string" ? input.reason : "";
    if (by.trim().length === 0 || by.length > 128) return fail("EVIDENCE_REQUIRED", "reconciledBy");
    if (why.trim().length === 0 || why.length > 500) return fail("EVIDENCE_REQUIRED", "reason");
    const m = validateOutcomeMetadata(input);
    if (!m.ok) return fail("INVALID_METADATA", m.field);
    const recon = { source: "MANUAL_ADMIN" as const, reconciledBy: by, reason: why };
    if (input.outcome === "PROVEN_NOT_SENT") {
      if (input.actualCostMicroUsd !== undefined || m.value.providerRequestId !== null)
        return fail("INVALID_INPUT", "actualCostMicroUsd");
      return { ok: true, value: { to: "PROVEN_NOT_SENT", actualCostMicroUsd: 0n, usage: null, metadata: NO_META, reconciliation: recon } };
    }
    if (input.outcome !== "COMPLETED_KNOWN_COST" && input.outcome !== "FAILED_KNOWN_COST") return fail("INVALID_INPUT", "outcome");
    // Manual cost: a BigInt only (never a number or string), within PostgreSQL's signed BIGINT. No multiple-of-ceiling cap:
    // an actual cost above the estimated ceiling is legitimate and must stay recordable.
    if (typeof input.actualCostMicroUsd !== "bigint" || input.actualCostMicroUsd < 0n || input.actualCostMicroUsd > PG_BIGINT_MAX) return fail("INVALID_COST", "actualCostMicroUsd");
    return { ok: true, value: { to: input.outcome, actualCostMicroUsd: input.actualCostMicroUsd, usage: null, metadata: m.value, reconciliation: recon } };
  }
  return fail("INVALID_INPUT", "source");
}

/** The state of a GENUINE claim, or null for anything else (forged, copied, proxied). Never reads public fields of the argument. */
export function genuineClaimState(c: unknown): "CLAIMED" | "INVOKED" | "ABANDONED" | null {
  if (typeof c !== "object" || c === null) return null;
  const r = claimRecords.get(c);
  return r ? r.state : null;
}
/** The registered binding of a GENUINE claim, or null. Reads private state only (no getter on the argument runs). */
export function genuineClaimBinding(c: unknown): TicketBinding | null {
  if (typeof c !== "object" || c === null) return null;
  const r = claimRecords.get(c);
  return r ? { attemptId: r.attemptId, jobId: r.jobId, authorizationFingerprint: r.authorizationFingerprint } : null;
}
