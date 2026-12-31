import { describe, expect, it } from "vitest";
import vm from "node:vm";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { takeProviderSendTicketIssuer, takeSealedEvidenceRegistrar } from "../src/modules/providerSpend/providerSpend.evidence";
import { takeOutcomeMinter } from "../src/modules/claudeTransport/claudeTransportOutcome";
import { holderOfCaller } from "../src/modules/providerSpend/providerSpend.capability";

/**
 * R3-4C.4C.1 capability ownership. A take-once export alone does not prove that only the intended module can acquire a capability: any
 * module that imported the taker first would win it (forging tickets or evidence) or burn it (denying the owner). Takers therefore grant
 * by CALLER IDENTITY: the exact owner module or an offline test file; anybody else is refused without consuming anything.
 *
 * The callers below are simulated with `vm.runInThisContext(..., { filename })`, which gives a call site with that file name exactly as a
 * module loaded from that path would have. The REAL owners (the spend service's lazy issuer take, the transport's minter take and the
 * outcome module's registrar take) are exercised by the service, transport and outcome suites. SCOPE: ordinary application code and
 * mistakes. Code that can run arbitrary JavaScript in this process (or write a file under a `tests/` directory) is not defended against.
 */
const as = (filename?: string) => vm.runInThisContext("(function caller(take){ return take(); })", filename ? { filename } : undefined) as (t: () => unknown) => unknown;
const ROGUE = as("/srv/app/src/modules/rogue/rogue.ts");
const SERVICE = as("/srv/app/apps/backend/src/modules/providerSpend/providerSpend.service.ts");
const TRANSPORT = as("/srv/app/apps/backend/src/modules/claudeTransport/authorizedClaudeTransport.ts");
const OUTCOME = as("/srv/app/apps/backend/src/modules/claudeTransport/claudeTransportOutcome.ts");

describe("unauthorized callers can neither acquire nor burn a capability", () => {
  it("an ordinary module is refused for the issuer, the minter and the registrar, and the refusal consumes nothing", () => {
    for (const take of [takeProviderSendTicketIssuer, takeOutcomeMinter, takeSealedEvidenceRegistrar]) {
      expect(() => ROGUE(take as () => unknown), take.name).toThrow(/not available to this caller/);
      expect(() => ROGUE(take as () => unknown), take.name).toThrow(/not available to this caller/); // repeatedly: still refused, still nothing consumed
    }
  });
  it("import order does not matter: a rogue attempt BEFORE the owner does not deny the owner, and the owner is still limited to one take", () => {
    expect(() => ROGUE(takeProviderSendTicketIssuer)).toThrow();
    expect(typeof SERVICE(takeProviderSendTicketIssuer)).toBe("function"); // the owner still gets it
    expect(() => ROGUE(takeProviderSendTicketIssuer)).toThrow(/not available/); // ... and the rogue is still refused afterwards
    expect(() => SERVICE(takeProviderSendTicketIssuer)).toThrow(/already been taken/); // owner class: once
    expect(typeof takeProviderSendTicketIssuer()).toBe("function"); // this test file is a separate (TEST) holder class and is not starved
  });
  it("each capability belongs to its OWN owner only (the service cannot take the minter or registrar; the transport cannot take the issuer)", () => {
    expect(() => SERVICE(takeOutcomeMinter)).toThrow(/not available/);
    expect(() => SERVICE(takeSealedEvidenceRegistrar)).toThrow(/not available/);
    expect(() => TRANSPORT(takeProviderSendTicketIssuer)).toThrow(/not available/);
    expect(() => TRANSPORT(takeSealedEvidenceRegistrar)).toThrow(/not available/);
    expect(() => OUTCOME(takeProviderSendTicketIssuer)).toThrow(/not available/);
    expect(typeof TRANSPORT(takeOutcomeMinter)).toBe("object");
    expect(() => TRANSPORT(takeOutcomeMinter)).toThrow(/already been taken/);
    expect(typeof takeOutcomeMinter()).toBe("object"); // TEST class
  });
  it("an unauthorized caller cannot register fabricated evidence (it cannot obtain the registrar)", () => {
    expect(() => ROGUE(takeSealedEvidenceRegistrar)).toThrow(/not available/);
    expect(() => SERVICE(takeSealedEvidenceRegistrar)).toThrow(/not available/);
  });
  it("lookalike files and anonymous code are not owners", () => {
    const refused = [
      "/srv/app/src/modules/other/providerSpend.service.ts",
      "/srv/app/src/modules/providerSpend/providerSpend.service.ts.bak",
      "/srv/app/src/modules/providerSpend/providerSpend.service.tsx",
      "/srv/app/src/modules/providerSpend/xproviderSpend.service.ts",
      "/srv/app/src/modules/providerSpend/sub/providerSpend.service.ts/../evil.ts",
      "/srv/app/src/modules/providerSpend/providerSpend.service.ts/evil.ts",
      "/srv/app/src/modules/providerSpend/providerSpend.evidence.ts",
      "/srv/app/src/mytests/x.ts", // not a tests directory
      "/srv/app/src/lib/testsupport/x.ts",
    ];
    for (const f of refused) expect(() => as(f)(takeProviderSendTicketIssuer), f).toThrow(/not available/);
    expect(() => as(undefined)(takeProviderSendTicketIssuer)).toThrow(/not available/); // anonymous eval-style code
    expect(() => as("evalmachine.<anonymous>")(takeProviderSendTicketIssuer)).toThrow(/not available/);
  });
  it("Windows paths, file URLs and query suffixes of the real owner file are recognised", () => {
    const re = /\/modules\/providerSpend\/providerSpend\.service\.(?:ts|js|mjs|cjs)$/;
    // `taker` plays the take function: holderOfCaller classifies ITS caller, which is the simulated module
    const holder = (file: string) => as(file)(() => holderOfCaller(re));
    expect(holder("C:\\repo\\apps\\backend\\src\\modules\\providerSpend\\providerSpend.service.ts")).toBe("OWNER");
    expect(holder("file:///C:/repo/apps/backend/dist/modules/providerSpend/providerSpend.service.js?v=1")).toBe("OWNER");
    expect(holder("/app/dist/modules/providerSpend/providerSpend.service.mjs")).toBe("OWNER");
    expect(holder("C:\\repo\\apps\\backend\\tests\\anything.unit.test.ts")).toBe("TEST");
    expect(holder("/srv/app/src/modules/rogue/rogue.ts")).toBeNull();
  });
  describe("R3-4C.4C.3 test capabilities exist ONLY in exact test mode (NODE_ENV === 'test')", () => {
    const OWNER_RE = /\/modules\/providerSpend\/providerSpend\.service\.(?:ts|js|mjs|cjs)$/;
    const holder = (file: string) => as(file)(() => holderOfCaller(OWNER_RE));
    const withEnv = <T,>(value: string | undefined, fn: () => T): T => {
      const prev = process.env.NODE_ENV;
      if (value === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = value;
      try { return fn(); } finally { if (prev === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = prev; }
    };
    const TESTS_CALLER = "/srv/app/apps/backend/tests/some.unit.test.ts";
    it("a tests/ caller is a TEST holder in test mode (positive) and NOT in production, development, staging, unset, empty or unexpected values", () => {
      expect(withEnv("test", () => holder(TESTS_CALLER))).toBe("TEST");
      for (const v of ["production", "development", "staging", "", "Test", "TEST", "test ", " test", "prod", "testing", "tests", undefined])
        expect(withEnv(v, () => holder(TESTS_CALLER)), String(v)).toBeNull();
    });
    it("all three capabilities: refused outside test mode WITHOUT being consumed, then actually acquirable in test mode (positive acquisition)", () => {
      const caller = as("/srv/app/apps/backend/tests/ownership.unit.test.ts");
      // the registrar is the one capability this file never takes as a real TEST holder elsewhere, so it can prove consume-then-acquire
      for (const v of ["production", "development", "staging", "", undefined]) {
        for (const take of [takeSealedEvidenceRegistrar, takeProviderSendTicketIssuer, takeOutcomeMinter])
          expect(() => withEnv(v, () => caller(take as () => unknown)), `${String(v)}/${take.name}`).toThrow(/not available to this caller/);
      }
      expect(typeof withEnv("test", () => caller(takeSealedEvidenceRegistrar))).toBe("function"); // not consumed by the refusals above
      expect(() => withEnv("test", () => caller(takeSealedEvidenceRegistrar))).toThrow(/already been taken/);
    });
    it("OWNER precedence: a legitimate owner path is an OWNER in EVERY environment, even under a deployment path with a tests/ ancestor", () => {
      const owner = "/opt/tests/app/dist/modules/providerSpend/providerSpend.service.js";
      for (const v of ["production", "development", "staging", "", "test", undefined]) expect(withEnv(v, () => holder(owner)), String(v)).toBe("OWNER");
      expect(withEnv("production", () => holder("C:\\deploy\\tests\\app\\dist\\modules\\providerSpend\\providerSpend.service.js"))).toBe("OWNER");
    });
    it("a production deployment directory containing tests/ does NOT give unrelated callers test privileges (outside test mode)", () => {
      for (const unrelated of ["/opt/tests/app/dist/modules/rogue/rogue.js", "/opt/tests/app/dist/modules/providerSpend/providerSpend.evidence.js", "C:\\deploy\\tests\\app\\dist\\x.js"])
        for (const v of ["production", "development", "staging", "", undefined]) expect(withEnv(v, () => holder(unrelated)), `${unrelated}/${String(v)}`).toBeNull();
      // by design the test-mode exception is path-based, so in exact test mode such a path IS a test holder (documented limit)
      expect(withEnv("test", () => holder("/opt/tests/app/dist/modules/rogue/rogue.js"))).toBe("TEST");
    });
    it("lookalike owner paths stay refused in every environment, including test mode", () => {
      for (const f of ["/srv/app/src/modules/other/providerSpend.service.ts", "/srv/app/src/modules/providerSpend/providerSpend.service.ts.bak", "/srv/app/src/modules/providerSpend/xproviderSpend.service.ts"])
        for (const v of ["production", "test"]) expect(withEnv(v, () => holder(f)), `${f}/${v}`).toBeNull();
    });
  });
  it("the stack inspection restores Error.prepareStackTrace and Error.stackTraceLimit, even when the limit was tampered with", () => {
    const prev = Error.prepareStackTrace, lim = Error.stackTraceLimit;
    Error.stackTraceLimit = 0;
    try {
      expect(() => ROGUE(takeProviderSendTicketIssuer)).toThrow(/not available/); // still fail-closed with a zero limit
      expect(Error.stackTraceLimit).toBe(0);
    } finally {
      Error.stackTraceLimit = lim;
    }
    expect(Error.prepareStackTrace).toBe(prev);
  });
});

// ---- dependency closure: the financial service must not reach the transport or the SDK -------------------------------------------
const SRC = join(__dirname, "..", "src");
const strip = (t: string) => t.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
const specifiersOf = (code: string): string[] => {
  const out: string[] = [];
  for (const m of code.matchAll(/\bfrom\s*["']([^"']+)["']/g)) out.push(m[1]!);
  for (const m of code.matchAll(/^\s*import\s*["']([^"']+)["']/gm)) out.push(m[1]!);
  for (const m of code.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g)) out.push(m[1]!);
  for (const m of code.matchAll(/\brequire\(\s*["']([^"']+)["']\s*\)/g)) out.push(m[1]!);
  return out;
};
const resolveSpec = (from: string, spec: string): string | null => {
  const base = resolve(dirname(from), spec);
  for (const c of [`${base}.ts`, join(base, "index.ts")]) if (existsSync(c)) return c;
  return null;
};
/** Transitive closure over relative imports (static, dynamic and require); bare specifiers are returned separately. */
function closure(entry: string): { files: Set<string>; bare: Set<string> } {
  const files = new Set<string>(), bare = new Set<string>();
  const stack = [entry];
  while (stack.length) {
    const f = stack.pop()!;
    if (files.has(f)) continue;
    files.add(f);
    for (const s of specifiersOf(strip(readFileSync(f, "utf8")))) {
      if (s.startsWith(".")) { const r = resolveSpec(f, s); if (r) stack.push(r); } else bare.add(s);
    }
  }
  return { files, bare };
}
const rel = (f: string) => f.slice(SRC.length + 1).replace(/\\/g, "/");

describe("dependency closure (R3-4C.4C.1)", () => {
  it("the financial service does not reach the Claude transport, the Anthropic SDK or any planner/slide module", () => {
    const { files, bare } = closure(join(SRC, "modules", "providerSpend", "providerSpend.service.ts"));
    expect(files.size).toBeGreaterThan(5); // not vacuous
    const paths = [...files].map(rel);
    expect(paths.filter((p) => /claudeTransport|lib\/slides|planner|experiments/.test(p))).toEqual([]);
    expect([...bare].filter((b) => /anthropic/i.test(b))).toEqual([]);
  });
  it("the evidence and capability modules (the trusted read side) are SDK-free and dependency-light", () => {
    for (const f of ["providerSpend.evidence.ts", "providerSpend.capability.ts"]) {
      const { files, bare } = closure(join(SRC, "modules", "providerSpend", f));
      expect([...files].map(rel).filter((p) => /claudeTransport|lib\/slides/.test(p)), f).toEqual([]);
      expect([...bare].filter((b) => /anthropic/i.test(b)), f).toEqual([]);
    }
  });
  it("the outcome module reaches the spend evidence but never the SDK; only the authorized transport names the SDK", () => {
    const outcome = closure(join(SRC, "modules", "claudeTransport", "claudeTransportOutcome.ts"));
    expect([...outcome.bare].filter((b) => /anthropic/i.test(b))).toEqual([]);
    expect([...outcome.files].map(rel)).toContain("modules/providerSpend/providerSpend.evidence.ts");
    const transport = closure(join(SRC, "modules", "claudeTransport", "authorizedClaudeTransport.ts"));
    expect([...transport.bare].filter((b) => /anthropic/i.test(b))).toEqual(["@anthropic-ai/sdk"]);
  });
  it("no module outside claudeTransport imports the authorized transport or the outcome module (no second path to the capabilities)", () => {
    const { files } = closure(join(SRC, "modules", "providerSpend", "providerSpend.service.ts"));
    for (const f of files) expect(specifiersOf(strip(readFileSync(f, "utf8"))).filter((s) => /claudeTransport/.test(s)), rel(f)).toEqual([]);
  });
});
