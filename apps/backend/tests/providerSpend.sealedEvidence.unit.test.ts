import { describe, expect, it } from "vitest";
import {
  genuineKnownCostEvidence,
  normalizeFirstSettlement,
  takeProviderSendTicketIssuer,
  takeSealedEvidenceRegistrar,
  type FirstSettlementInput,
  type TicketBinding,
  type TicketClaim,
} from "../src/modules/providerSpend/providerSpend.evidence";
import { parseFrozenTokenPricing, priceUsageWithFrozenPricing } from "../src/modules/providerSpend/providerSpend.pricing";
import { PRICING, USAGE } from "./helpers/claudeTransportFixtures";

/**
 * R3-4C.4C.1 regression: known-cost settlement requires SEALED evidence; raw usage, copied/forged/proxied evidence and evidence of another
 * attempt, claim or authorization fingerprint are rejected, and a rejection poisons nothing (the legitimate settlement still works).
 * FIXTURES: this test file is a TEST-class holder of the issuer and the registrar (granted by caller identity because it lives under
 * `tests/`; production modules cannot obtain them). The genuine end-to-end path through the real transport is covered in
 * authorizedClaudeTransport.unit.test.ts.
 */
const issue = takeProviderSendTicketIssuer();
const registrar = takeSealedEvidenceRegistrar();
const px = parseFrozenTokenPricing(JSON.parse(JSON.stringify(PRICING)))!;
const FP = "a".repeat(64), FP2 = "b".repeat(64);
const TIMING = { sendAuthorizedAt: "2026-11-25T10:00:00.000", inFlightUntil: "2026-11-25T10:02:40.000" };
const B = (attemptId = "a1", jobId = "j1", fp = FP): TicketBinding => ({ attemptId, jobId, authorizationFingerprint: fp });
const invoked = (b = B()): TicketClaim => { const c = issue(b, TIMING).claim(b)!; c.markInvoked(); return c; };
const seal = (c: TicketClaim, settlement: "COMPLETED_KNOWN_COST" | "FAILED_KNOWN_COST" = "COMPLETED_KNOWN_COST", extra: Record<string, unknown> = {}) =>
  registrar({ claim: c, settlement, usage: USAGE, ...(settlement === "FAILED_KNOWN_COST" ? { errorCategory: "response-malformed" } : {}), ...extra } as any)!;
const genuine = (settlement: "COMPLETED_KNOWN_COST" | "FAILED_KNOWN_COST" = "COMPLETED_KNOWN_COST", b = B()) => {
  const claim = invoked(b);
  return { outcome: settlement, claim, evidence: seal(claim, settlement) } as FirstSettlementInput & { evidence: object; claim: TicketClaim };
};
const norm = (cmd: unknown, b = B()) => normalizeFirstSettlement(b, px, cmd as FirstSettlementInput);
const expectedCost = priceUsageWithFrozenPricing(px, USAGE)!.actualCostMicroUsd;

describe("genuine sealed evidence", () => {
  it("a genuine sealed success and a genuine sealed known-cost failure settle; the SERVICE prices the evidence's usage from the frozen snapshot", () => {
    const ok = norm(genuine("COMPLETED_KNOWN_COST"));
    expect(ok.ok && ok.value).toMatchObject({ to: "COMPLETED_KNOWN_COST", actualCostMicroUsd: expectedCost });
    const bad = norm(genuine("FAILED_KNOWN_COST"));
    expect(bad.ok && bad.value).toMatchObject({ to: "FAILED_KNOWN_COST", actualCostMicroUsd: expectedCost, metadata: { errorCategory: "response-malformed" } });
  });
  it("metadata comes from the private record: request id and status are preserved, never caller-chosen", () => {
    const claim = invoked();
    const evidence = seal(claim, "COMPLETED_KNOWN_COST", { providerRequestId: "req_genuine_1", httpStatus: 200 });
    const n = norm({ outcome: "COMPLETED_KNOWN_COST", claim, evidence });
    expect(n.ok && n.value.metadata).toEqual({ providerRequestId: "req_genuine_1", errorCategory: null, httpStatus: 200 });
  });
  it("repeated settlement mapping is deterministic and rejections poison nothing", () => {
    const g = genuine();
    const first = norm(g), second = norm(g);
    expect(first).toEqual(second);
    for (const bad of [{ ...g, usage: USAGE }, { ...g, evidence: { ...g.evidence } }, { ...g, outcome: "FAILED_KNOWN_COST" }]) expect(norm(bad).ok).toBe(false);
    expect(norm(g)).toEqual(first); // the legitimate claim and evidence are still usable
  });
});

describe("raw usage and caller-supplied metadata are never trusted", () => {
  it("raw usage with a genuine INVOKED claim (and no evidence) is rejected for both known-cost outcomes", () => {
    const claim = invoked();
    for (const outcome of ["COMPLETED_KNOWN_COST", "FAILED_KNOWN_COST"] as const)
      expect(norm({ outcome, claim, usage: USAGE })).toMatchObject({ ok: false, code: "INVALID_INPUT", field: "usage" });
  });
  it("usage, request id, status and error category supplied NEXT TO genuine evidence are rejected, not merged or overridden", () => {
    for (const [k, v] of [["usage", { input_tokens: 1, output_tokens: 1 }], ["providerRequestId", "req_forged"], ["httpStatus", 200], ["errorCategory", "forged"]] as const) {
      const g = genuine();
      expect(norm({ ...g, [k]: v }), k).toMatchObject({ ok: false, code: "INVALID_INPUT", field: k });
    }
  });
  it("accessors on the settlement input are rejected without running them", () => {
    const g = genuine();
    let ran = 0;
    const withGetter = Object.defineProperty({ outcome: g.outcome, claim: g.claim }, "evidence", { get() { ran++; return g.evidence; }, enumerable: true });
    expect(norm(withGetter).ok).toBe(false);
    const hiddenUsage = Object.defineProperty({ ...g }, "usage", { get() { ran++; return undefined; }, enumerable: true });
    expect(norm(hiddenUsage).ok).toBe(false);
    expect(ran).toBe(0);
  });
});

describe("fabricated, copied and proxied evidence", () => {
  it("structurally equivalent objects are not evidence", () => {
    const g = genuine();
    const fakes: unknown[] = [
      { kind: "SEALED_KNOWN_COST_EVIDENCE" },
      Object.freeze({ kind: "SEALED_KNOWN_COST_EVIDENCE" }),
      { ...g.evidence },
      JSON.parse(JSON.stringify(g.evidence)),
      new Proxy(g.evidence, {}),
      Object.create(Object.getPrototypeOf(g.evidence)),
      Object.create(g.evidence),
      null, undefined, "x", 1,
    ];
    for (const f of fakes) {
      expect(genuineKnownCostEvidence(f, B())).toBeNull();
      expect(norm({ outcome: g.outcome, claim: g.claim, evidence: f }).ok, String(f)).toBe(false);
    }
    expect(norm(g).ok).toBe(true);
  });
  it("a copied or proxied CLAIM next to genuine evidence is rejected", () => {
    const g = genuine();
    for (const c of [{ ...g.claim }, new Proxy(g.claim, {}), Object.create(Object.getPrototypeOf(g.claim))]) expect(norm({ ...g, claim: c }).ok).toBe(false);
  });
});

describe("evidence is bound to its attempt, claim and authorization fingerprint", () => {
  it("evidence of another attempt, job or authorization fingerprint is rejected for this binding", () => {
    const g = genuine("COMPLETED_KNOWN_COST", B("a1"));
    expect(norm(g, B("a2")).ok).toBe(false);
    expect(norm(g, B("a1", "j2")).ok).toBe(false);
    expect(norm(g, B("a1", "j1", FP2)).ok).toBe(false);
    expect(norm(g, B("a1")).ok).toBe(true);
  });
  it("evidence of ANOTHER genuine claim (even for the same binding) cannot settle with this claim", () => {
    const x = genuine(), y = genuine(); // two genuine INVOKED claims, same binding
    expect(norm({ outcome: "COMPLETED_KNOWN_COST", claim: y.claim, evidence: x.evidence })).toMatchObject({ ok: false, code: "EVIDENCE_REQUIRED", field: "evidence" });
    expect(norm({ outcome: "COMPLETED_KNOWN_COST", claim: x.claim, evidence: x.evidence }).ok).toBe(true);
  });
  it("evidence can only be created for a genuine INVOKED claim", () => {
    const t = issue(B(), TIMING);
    const claimed = t.claim(B())!;
    expect(registrar({ claim: claimed, settlement: "COMPLETED_KNOWN_COST", usage: USAGE })).toBeNull(); // CLAIMED
    const ab = issue(B(), TIMING).claim(B())!; ab.abandon();
    expect(registrar({ claim: ab, settlement: "COMPLETED_KNOWN_COST", usage: USAGE })).toBeNull(); // ABANDONED
    for (const f of [{ ...invoked() }, new Proxy(invoked(), {}), null]) expect(registrar({ claim: f, settlement: "COMPLETED_KNOWN_COST", usage: USAGE } as any)).toBeNull();
  });
});

describe("a failure cannot be upgraded, and conflicting evidence cannot coexist", () => {
  it("failure evidence cannot settle as COMPLETED (and success evidence cannot settle as FAILED)", () => {
    const f = genuine("FAILED_KNOWN_COST"), s = genuine("COMPLETED_KNOWN_COST");
    expect(norm({ ...f, outcome: "COMPLETED_KNOWN_COST" })).toMatchObject({ ok: false, code: "EVIDENCE_INSUFFICIENT", field: "evidence" });
    expect(norm({ ...s, outcome: "FAILED_KNOWN_COST" })).toMatchObject({ ok: false, code: "EVIDENCE_INSUFFICIENT", field: "evidence" });
  });
  it("the first evidence per claim fixes: an identical repeat returns the same evidence, a conflicting one (verdict, usage, metadata) is refused", () => {
    const claim = invoked();
    const a = seal(claim, "COMPLETED_KNOWN_COST");
    expect(seal(claim, "COMPLETED_KNOWN_COST")).toBe(a);
    expect(registrar({ claim, settlement: "FAILED_KNOWN_COST", usage: USAGE, errorCategory: "x" })).toBeNull();
    expect(registrar({ claim, settlement: "COMPLETED_KNOWN_COST", usage: { input_tokens: 1, output_tokens: 1 } })).toBeNull();
    expect(registrar({ claim, settlement: "COMPLETED_KNOWN_COST", usage: USAGE, providerRequestId: "req_other" })).toBeNull();
    expect(norm({ outcome: "COMPLETED_KNOWN_COST", claim, evidence: a }).ok).toBe(true);
  });
  it("registrar inputs are validated: accessors, proxies, secrets-looking ids, bad categories and non-plain usage create no evidence", () => {
    const claim = invoked();
    let ran = 0;
    const getter = Object.defineProperty({ claim, settlement: "COMPLETED_KNOWN_COST" }, "usage", { get() { ran++; return USAGE; }, enumerable: true });
    expect(registrar(getter as any)).toBeNull();
    expect(registrar(new Proxy({ claim, settlement: "COMPLETED_KNOWN_COST", usage: USAGE }, {}) as any)).toBeNull();
    expect(ran).toBe(0);
    for (const extra of [{ providerRequestId: "sk-ant-secret" }, { providerRequestId: "has space" }, { httpStatus: 42 }]) expect(registrar({ claim, settlement: "COMPLETED_KNOWN_COST", usage: USAGE, ...extra } as any), JSON.stringify(extra)).toBeNull();
    expect(registrar({ claim, settlement: "FAILED_KNOWN_COST", usage: USAGE, errorCategory: "Bad Category" })).toBeNull();
    expect(registrar({ claim, settlement: "FAILED_KNOWN_COST", usage: USAGE })).toBeNull(); // failure needs a category
    expect(registrar({ claim, settlement: "COMPLETED_KNOWN_COST", usage: { get input_tokens() { ran++; return 1; }, output_tokens: 1 } } as any)).toBeNull();
    expect(registrar({ claim, settlement: "COMPLETED_KNOWN_COST", usage: [1, 2] } as any)).toBeNull();
    expect(registrar({ claim, settlement: "COMPLETED_KNOWN_COST", usage: Object.create({ input_tokens: 1 }) } as any)).toBeNull();
    expect(ran).toBe(0);
  });
  it("evidence usage is a frozen snapshot: mutating the caller's object afterwards changes nothing", () => {
    const claim = invoked();
    const usage: any = { input_tokens: 10, output_tokens: 5 };
    const ev = registrar({ claim, settlement: "COMPLETED_KNOWN_COST", usage })!;
    usage.input_tokens = 999_999_999;
    const rec = genuineKnownCostEvidence(ev, B())!;
    expect((rec.usage as any).input_tokens).toBe(10);
    expect(Object.isFrozen(rec.usage) && Object.isFrozen(ev)).toBe(true);
    expect(() => { (rec.usage as any).input_tokens = 1; }).toThrow();
  });
});
