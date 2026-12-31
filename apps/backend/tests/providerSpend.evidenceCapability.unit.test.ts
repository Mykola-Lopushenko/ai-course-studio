import { describe, expect, it } from "vitest";
import {
  takeProviderSendTicketIssuer,
  isIssuedTicketFor,
  isTicketClaimFor,
  genuineClaimState,
  genuineTicketBinding,
  genuineTicketAuthorization,
  normalizeFirstSettlement,
  takeSealedEvidenceRegistrar,
  TicketClaimStateError,
  type TicketBinding,
} from "../src/modules/providerSpend/providerSpend.evidence";
import { PRICING, USAGE } from "./helpers/claudeTransportFixtures";
import { parseFrozenTokenPricing } from "../src/modules/providerSpend/providerSpend.pricing";

/**
 * R3-4C.4C D1 regression: the confirmed prototype-constructor forgery (probes H1 and H2 of R3-4C.4B.1) and every equivalent issuance path.
 * On the pre-fix code both probes returned `true`; here they must all fail. SCOPE: ordinary application APIs. Arbitrary hostile code that
 * can run in this process is NOT claimed to be defeated.
 */
const issue = takeProviderSendTicketIssuer();
const FP = "f".repeat(64);
const FP2 = "e".repeat(64);
const TIMING = { sendAuthorizedAt: "2026-11-25T10:00:00.000", inFlightUntil: "2026-11-25T10:02:40.000" };
const bind = (a = "a1", j = "j1", f = FP): TicketBinding => ({ attemptId: a, jobId: j, authorizationFingerprint: f });
const VICTIM = bind("victim", "jv", FP2);
const px = parseFrozenTokenPricing(JSON.parse(JSON.stringify(PRICING)))!;

describe("D1: no usable constructor on tickets or claims", () => {
  it("the issuer is a take-once capability and there is no exported unrestricted issuance function", async () => {
    expect(() => takeProviderSendTicketIssuer()).toThrow(/already been taken/);
    const mod = await import("../src/modules/providerSpend/providerSpend.evidence");
    expect(Object.keys(mod).filter((k) => /^(issue|create|make|mint|new)/i.test(k))).toEqual([]);
    expect(Object.keys(mod).filter((k) => /Ticket/.test(k) && typeof (mod as any)[k] === "function").sort()).toEqual(["TicketClaimStateError", "genuineTicketAuthorization", "genuineTicketBinding", "isIssuedTicketFor", "isTicketClaimFor", "takeProviderSendTicketIssuer"]);
    expect((mod as any).issueProviderSendTicket).toBeUndefined();
  });
  it("issuance still validates the binding and the authorization window", () => {
    expect(() => issue(bind("", "j"), TIMING)).toThrow(RangeError);
    expect(() => issue(bind("a", ""), TIMING)).toThrow(RangeError);
    expect(() => issue(bind("a", "j", "short"), TIMING)).toThrow(RangeError);
    expect(() => issue(bind("a", "j", "G".repeat(64)), TIMING)).toThrow(RangeError);
    expect(() => issue(null as any, TIMING)).toThrow(RangeError);
    expect(() => issue(bind(), null as any)).toThrow(RangeError);
    expect(() => issue(bind(), { sendAuthorizedAt: "yesterday", inFlightUntil: TIMING.inFlightUntil })).toThrow(RangeError);
  });
  it("D1 probe 1: the ticket prototype offers no constructor, so no ticket for another attempt can be registered", () => {
    const t = issue(bind(), TIMING);
    const proto = Object.getPrototypeOf(t);
    expect((t as any).constructor).toBeUndefined();
    expect(proto.constructor).toBeUndefined();
    expect(Object.getPrototypeOf(proto)).toBeNull();
    expect(Object.isFrozen(proto)).toBe(true);
    expect(() => new (proto.constructor as any)(VICTIM)).toThrow(TypeError);
    expect(() => Reflect.construct(proto.constructor as any, [VICTIM])).toThrow(TypeError);
    // Object-based fallbacks create ordinary, unregistered objects
    const viaObject = Reflect.construct(Object, [], (t as any).constructor ?? Object);
    expect(isIssuedTicketFor(viaObject, VICTIM)).toBe(false);
  });
  it("D1 probe 2: the claim prototype offers no constructor, so no INVOKED claim can be fabricated", () => {
    const c = issue(bind(), TIMING).claim(bind())!;
    const proto = Object.getPrototypeOf(c);
    expect((c as any).constructor).toBeUndefined();
    expect(proto.constructor).toBeUndefined();
    expect(Object.getPrototypeOf(proto)).toBeNull();
    expect(Object.isFrozen(proto)).toBe(true);
    const fakeRecord = { ...VICTIM, state: "INVOKED", ticket: { state: "INVOKED" } };
    expect(() => new (proto.constructor as any)(fakeRecord)).toThrow(TypeError);
    expect(() => Reflect.construct(proto.constructor as any, [fakeRecord])).toThrow(TypeError);
  });
  it("prototype cloning, copying and prototype-method misuse never register anything", () => {
    const t = issue(bind(), TIMING);
    const c = t.claim(bind())!;
    c.markInvoked();
    const candidates: unknown[] = [
      Object.create(Object.getPrototypeOf(t)),
      Object.create(Object.getPrototypeOf(c)),
      Object.defineProperties(Object.create(Object.getPrototypeOf(c)), { attemptId: { value: "victim" }, jobId: { value: "jv" }, authorizationFingerprint: { value: FP2 }, state: { value: "INVOKED" } }),
      { ...t }, { ...c }, structuredClone({ attemptId: "victim" }), JSON.parse(JSON.stringify(c)), new Proxy(c, {}), new Proxy(t, {}),
      Object.setPrototypeOf({ attemptId: "victim", jobId: "jv", authorizationFingerprint: FP2 }, Object.getPrototypeOf(c)),
    ];
    for (const f of candidates) {
      expect(isTicketClaimFor(f, VICTIM, "INVOKED")).toBe(false);
      expect(isIssuedTicketFor(f, VICTIM)).toBe(false);
      expect(genuineClaimState(f)).toBeNull();
      expect(genuineTicketBinding(f)).toBeNull();
      expect(genuineTicketAuthorization(f)).toBeNull();
    }
    const protoClaim = Object.getPrototypeOf(t).claim;
    expect(protoClaim.call(Object.create(Object.getPrototypeOf(t)), bind())).toBeNull(); // forged `this`
    expect(() => Object.getOwnPropertyDescriptor(Object.getPrototypeOf(c), "markInvoked")!.value.call({})).toThrow(TicketClaimStateError);
  });
  it("prototypes and capability objects cannot be patched, extended or re-pointed", () => {
    const t: any = issue(bind(), TIMING);
    const c: any = t.claim(bind());
    for (const o of [t, c]) {
      const p = Object.getPrototypeOf(o);
      expect(() => { p.claim = () => null; }).toThrow();
      expect(() => { p.markInvoked = () => undefined; }).toThrow();
      expect(() => { p.constructor = Object; }).toThrow();
      expect(() => Object.defineProperty(p, "constructor", { value: Object })).toThrow();
      expect(() => Object.setPrototypeOf(p, {})).toThrow();
      expect(() => { o.extra = 1; }).toThrow();
      expect(() => Object.setPrototypeOf(o, {})).toThrow();
      expect(Object.isFrozen(o)).toBe(true);
    }
  });
  it("a genuine owner is undisturbed by forged callers and duplicates, and INVOKED/ABANDONED stay irreversible", () => {
    const t = issue(bind(), TIMING);
    expect(t.claim(VICTIM)).toBeNull();
    expect(t.claim({ ...bind(), attemptId: "other" })).toBeNull();
    expect(t.state).toBe("ISSUED");
    const c = t.claim(bind())!;
    expect(t.claim(bind())).toBeNull();
    expect(c.state).toBe("CLAIMED");
    c.markInvoked();
    expect(() => c.abandon()).toThrow(TicketClaimStateError);
    expect(c.state).toBe("INVOKED");
    expect(t.state).toBe("INVOKED");
  });
  it("claim reads each member of the caller's binding exactly once", () => {
    const t = issue(bind(), TIMING);
    let reads = 0;
    const b = { get attemptId() { reads++; return "a1"; }, get jobId() { reads++; return "j1"; }, get authorizationFingerprint() { reads++; return FP; } };
    expect(t.claim(b as any)).not.toBeNull();
    expect(reads).toBe(3);
  });
  it("the genuine ticket authorization exposes only registered timing, never caller-chosen values", () => {
    const t = issue(bind(), TIMING, { wallMs: 1_000, monoMs: 5 });
    expect(genuineTicketAuthorization(t)).toEqual({ ...bind(), ...TIMING, receivedWallMs: 1_000, receivedMonoMs: 5 });
    expect(Object.isFrozen(genuineTicketAuthorization(t))).toBe(true);
  });
  it("settlement variants still demand the genuine claim in the right state (no raw-ticket or constructor path)", () => {
    const t = issue(bind(), TIMING);
    expect(normalizeFirstSettlement(bind(), px, { outcome: "UNKNOWN_COST", claim: t as any }).ok).toBe(false);
    expect(normalizeFirstSettlement(bind(), px, { outcome: "PROVEN_NOT_SENT", claim: t as any }).ok).toBe(false);
    const c = t.claim(bind())!;
    expect(normalizeFirstSettlement(bind(), px, { outcome: "PROVEN_NOT_SENT", claim: c }).ok).toBe(false); // CLAIMED only
    c.markInvoked();
    const evidence = takeSealedEvidenceRegistrar()({ claim: c, settlement: "COMPLETED_KNOWN_COST", usage: USAGE })!; // this test file is a TEST-class holder
    expect(normalizeFirstSettlement(bind(), px, { outcome: "COMPLETED_KNOWN_COST", claim: c, evidence }).ok).toBe(true);
    expect(normalizeFirstSettlement(bind("a2"), px, { outcome: "COMPLETED_KNOWN_COST", claim: c, evidence }).ok).toBe(false);
  });
});
