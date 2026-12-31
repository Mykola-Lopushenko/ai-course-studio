import { describe, expect, it } from "vitest";
import {
  normalizeFirstSettlement,
  genuineKnownCostEvidence,
  takeEvidenceSupersessor,
  takeProviderSendTicketIssuer,
  takeRollbackWitnessMinter,
  takeSealedEvidenceRegistrar,
  type FirstSettlementInput,
  type TicketBinding,
  type TicketClaim,
} from "../src/modules/providerSpend/providerSpend.evidence";
import { parseFrozenTokenPricing, priceUsageWithFrozenPricing } from "../src/modules/providerSpend/providerSpend.pricing";
import { PRICING, USAGE } from "./helpers/claudeTransportFixtures";

/**
 * R3-4C.5B.4: TENTATIVE ACCEPTED evidence, the take-once ROLLBACK WITNESS and ONE-TIME rollback-bound supersession (sealed evidence lifecycle).
 * This test file is a TEST-class holder of the registrar, the supersessor and the witness minter (granted by caller identity because it lives under
 * `tests/`; production modules other than the transport outcome module and the publication finalizer cannot obtain them).
 */
const issue = takeProviderSendTicketIssuer();
const registrar = takeSealedEvidenceRegistrar();
const supersessor = takeEvidenceSupersessor();
const mint = takeRollbackWitnessMinter();
const px = parseFrozenTokenPricing(JSON.parse(JSON.stringify(PRICING)))!;
const FP = "a".repeat(64), FP2 = "b".repeat(64);
const TIMING = { sendAuthorizedAt: "2026-11-25T10:00:00.000", inFlightUntil: "2026-11-25T10:02:40.000" };
const B = (attemptId = "a1", jobId = "j1", fp = FP): TicketBinding => ({ attemptId, jobId, authorizationFingerprint: fp });
const invoked = (b = B()): TicketClaim => { const c = issue(b, TIMING).claim(b)!; c.markInvoked(); return c; };
const EXEC = { executionId: "exec-0001-abcdef", workerId: "worker-1", claimedAtMs: 1_700_000_000_000 };
const tentative = (claim: TicketClaim, exec = EXEC) =>
  registrar({ claim, settlement: "COMPLETED_KNOWN_COST", usage: USAGE, providerRequestId: "req_t1", httpStatus: 200, tentative: exec } as any)!;
const witness = (b = B(), exec = EXEC) => mint({ ...b, ...exec })!;
const expectedCost = priceUsageWithFrozenPricing(px, USAGE)!.actualCostMicroUsd;
const norm = (cmd: unknown, b = B()) => normalizeFirstSettlement(b, px, cmd as FirstSettlementInput);

describe("tentative ACCEPTED evidence", () => {
  it("R1. is genuine evidence that settles exactly like ordinary ACCEPTED evidence (COMPLETED_KNOWN_COST, the SERVICE prices the sealed usage)", () => {
    const claim = invoked(); const ev = tentative(claim);
    expect(genuineKnownCostEvidence(ev, B())).toMatchObject({ settlement: "COMPLETED_KNOWN_COST", providerRequestId: "req_t1", httpStatus: 200, errorCategory: null });
    const n = norm({ outcome: "COMPLETED_KNOWN_COST", claim, evidence: ev });
    expect(n.ok && n.value).toMatchObject({ to: "COMPLETED_KNOWN_COST", actualCostMicroUsd: expectedCost });
  });
  it("R2. ONLY ACCEPTED evidence can be tentative: tentative FAILED evidence and a malformed execution are refused (nothing registered)", () => {
    const claim = invoked();
    expect(registrar({ claim, settlement: "FAILED_KNOWN_COST", usage: USAGE, errorCategory: "response-rejected", tentative: EXEC } as any)).toBeNull();
    for (const bad of [{ ...EXEC, executionId: "x" }, { ...EXEC, workerId: "" }, { ...EXEC, claimedAtMs: 0 }, { ...EXEC, claimedAtMs: 1.5 }, { ...EXEC, extra: 1 }, null, "exec"])
      expect(registrar({ claim, settlement: "COMPLETED_KNOWN_COST", usage: USAGE, tentative: bad } as any), JSON.stringify(bad)).toBeNull();
    expect(tentative(claim)).not.toBeNull(); // the claim was not poisoned by the refusals
  });
});

describe("rollback-bound supersession (one time, witness bound to attempt, job, fingerprint, execution and epoch)", () => {
  it("R3. a genuine witness supersedes the tentative evidence ONCE: the new evidence is genuine REJECTED evidence with the ORIGINAL usage, request id and status; the old evidence is no authority", () => {
    const claim = invoked(); const old = tentative(claim); const w = witness();
    const next = supersessor.supersede(old, w)!;
    expect(next).not.toBeNull();
    expect(next).not.toBe(old);
    expect(genuineKnownCostEvidence(next, B())).toMatchObject({ settlement: "FAILED_KNOWN_COST", errorCategory: "response-rejected", providerRequestId: "req_t1", httpStatus: 200 });
    expect(genuineKnownCostEvidence(old, B())).toBeNull(); // superseded ACCEPTED evidence can never authorize a settlement
    expect(norm({ outcome: "COMPLETED_KNOWN_COST", claim, evidence: old }).ok).toBe(false);
    const n = norm({ outcome: "FAILED_KNOWN_COST", claim, evidence: next });
    expect(n.ok && n.value).toMatchObject({ to: "FAILED_KNOWN_COST", actualCostMicroUsd: expectedCost, metadata: { errorCategory: "response-rejected", providerRequestId: "req_t1" } });
  });
  it("R4. repeated witness use and a second supersession are refused (witness consumed, evidence already superseded)", () => {
    const claim = invoked(); const old = tentative(claim); const w = witness();
    expect(supersessor.supersede(old, w)).not.toBeNull();
    expect(supersessor.supersede(old, w)).toBeNull();
    const claim2 = invoked(B("a2", "j2")); const old2 = tentative(claim2);
    expect(supersessor.supersede(old2, w)).toBeNull(); // the consumed witness (a1/j1) cannot authorize another attempt either
  });
  it("R5. forged, copied, cloned and proxied witnesses cannot supersede, and a refusal consumes NOTHING (the genuine witness still works)", () => {
    const claim = invoked(); const old = tentative(claim); const w = witness();
    const forged = { kind: "ROLLBACK_WITNESS", attemptId: "a1", jobId: "j1", authorizationFingerprint: FP, ...EXEC };
    const spread = { ...w };
    const proto = Object.create(Object.getPrototypeOf(w)); Object.assign(proto, w);
    const proxy = new Proxy(w, {});
    for (const bad of [forged, spread, proto, proxy, Object.freeze({ kind: "ROLLBACK_WITNESS" }), {}, null, undefined, "w", 1]) expect(supersessor.supersede(old, bad as any)).toBeNull();
    expect(genuineKnownCostEvidence(old, B())).not.toBeNull(); // the tentative evidence is untouched
    expect(supersessor.supersede(old, w)).not.toBeNull();
  });
  it("R6. a forged or cloned ACCEPTED evidence object cannot be superseded", () => {
    const claim = invoked(); const old = tentative(claim); const w = witness();
    for (const bad of [{ ...old }, Object.create(Object.getPrototypeOf(old)), new Proxy(old, {}), { kind: "SEALED_KNOWN_COST_EVIDENCE" }, null]) expect(supersessor.supersede(bad as any, w)).toBeNull();
    expect(supersessor.supersede(old, w)).not.toBeNull();
  });
  it("R7. a witness for another attempt, job, authorization fingerprint, execution id, worker or ownership epoch is refused and NOT consumed", () => {
    const claim = invoked(); const old = tentative(claim);
    const wrong = [
      witness(B("a9")), witness(B("a1", "j9")), witness(B("a1", "j1", FP2)),
      witness(B(), { ...EXEC, executionId: "exec-9999-abcdef" }), witness(B(), { ...EXEC, workerId: "worker-2" }), witness(B(), { ...EXEC, claimedAtMs: EXEC.claimedAtMs + 1 }),
    ];
    for (const w of wrong) expect(w).not.toBeNull();
    for (const w of wrong) expect(supersessor.supersede(old, w)).toBeNull();
    expect(genuineKnownCostEvidence(old, B())).not.toBeNull();
    expect(supersessor.supersede(old, witness())).not.toBeNull(); // the matching witness still works: nothing was consumed or poisoned
  });
  it("R8. NO supersession after a confirmed commit: finalized evidence is final, and ordinary (non-tentative) ACCEPTED evidence can never be superseded", () => {
    const claim = invoked(); const old = tentative(claim);
    expect(supersessor.finalizeCommitted(old)).toBe(true);
    expect(supersessor.supersede(old, witness())).toBeNull();
    expect(genuineKnownCostEvidence(old, B())).not.toBeNull(); // still the genuine COMPLETED evidence
    const claim2 = invoked(B("a2", "j2")); const ordinary = registrar({ claim: claim2, settlement: "COMPLETED_KNOWN_COST", usage: USAGE } as any)!;
    expect(supersessor.supersede(ordinary, witness(B("a2", "j2")))).toBeNull();
    expect(supersessor.finalizeCommitted(ordinary)).toBe(false);
  });
  it("R9. finalizing superseded evidence is refused; conflicting evidence after supersession is refused; the identical REJECTED repeat returns the superseding evidence", () => {
    const claim = invoked(); const old = tentative(claim); const next = supersessor.supersede(old, witness())!;
    expect(supersessor.finalizeCommitted(old)).toBe(false);
    expect(registrar({ claim, settlement: "COMPLETED_KNOWN_COST", usage: USAGE, providerRequestId: "req_t1", httpStatus: 200 } as any)).toBeNull();
    expect(registrar({ claim, settlement: "FAILED_KNOWN_COST", usage: USAGE, providerRequestId: "req_t1", httpStatus: 200, errorCategory: "response-rejected" } as any)).toBe(next);
    expect(registrar({ claim, settlement: "FAILED_KNOWN_COST", usage: USAGE, errorCategory: "response-malformed" } as any)).toBeNull();
  });
  it("R10. the supersessor offers no way to choose usage, cost, metadata or a verdict: it is exactly {supersede, finalizeCommitted}", () => {
    expect(Object.keys(supersessor).sort()).toEqual(["finalizeCommitted", "supersede"]);
    expect(Object.isFrozen(supersessor)).toBe(true);
    expect(supersessor.supersede.length).toBe(2);
  });
  it("R11. malformed witness bindings are not minted (plain data only, fixed fields, 64-hex fingerprint)", () => {
    for (const bad of [{ ...B(), ...EXEC, extra: 1 }, { ...B("", "j1"), ...EXEC }, { ...B("a1", "j1", "short"), ...EXEC }, { ...B(), ...EXEC, claimedAtMs: -1 }, null, "x"]) expect(mint(bad as any)).toBeNull();
    const accessor = Object.defineProperty({ ...B(), ...EXEC }, "attemptId", { get() { throw new Error("must not run"); }, enumerable: true });
    expect(mint(accessor as any)).toBeNull();
  });
});

describe("capability ownership", () => {
  it("R12. the witness minter and the supersessor are TAKE-ONCE per holder: a second take is refused", () => {
    expect(() => takeRollbackWitnessMinter()).toThrow();
    expect(() => takeEvidenceSupersessor()).toThrow();
  });
});
