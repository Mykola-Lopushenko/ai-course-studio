import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";
import { zodToJsonSchema } from "zod-to-json-schema";
import {
  editSlideDeckInputSchema,
  slideCoreSchema,
  slideDeckAiOutputSchema,
} from "@ai-course-builder/shared";

/**
 * P2 isolation guard: the experimental renderer must not be reachable from any production code path, and the P1
 * v1 protections must still hold. These are source-level checks (no git needed).
 */
const SRC = join(__dirname, "..", "src");
const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : /(?<!\.d)\.(ts|js)$/.test(p) ? [p] : [];
  });
const stripComments = (src: string) =>
  src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
const files = walk(SRC);

/** A4-R3-4C.3.3: directories whose files must never mention slide code (textual guard). */
const isGuardedDir = (p: string) => /^(modules\/(providerSpend|slidePlanAvailability)\/|lib\/providerModels\/)/.test(p.replace(/\\/g, "/"));
const MANDATORY_GUARDED = [
  "lib/providerModels/verifiedModels.ts",
  "modules/providerSpend/providerSpend.accounting.ts",
  "modules/providerSpend/providerSpend.config.ts",
  "modules/providerSpend/providerSpend.evidence.ts",
  "modules/providerSpend/providerSpend.pricing.ts",
  "modules/providerSpend/providerSpend.serialize.ts",
  "modules/providerSpend/providerSpend.service.ts",
  "modules/providerSpend/providerSpend.time.ts",
  "modules/providerSpend/slidePlanSpendBindings.ts",
  "modules/slidePlanAvailability/slidePlanAvailability.gate.ts",
  "modules/slidePlanAvailability/slidePlanAvailability.ts",
  "modules/slidePlanAvailability/slidePlanProduction.config.ts",
] as const;
const coverageGaps = (treePaths: string[], mandatory: readonly string[], selected: (p: string) => boolean = isGuardedDir) => {
  const tree = new Set(treePaths.map((p) => p.replace(/\\/g, "/")));
  return { missing: mandatory.filter((m) => !tree.has(m)), unselected: mandatory.filter((m) => tree.has(m) && !selected(m)) };
};
const inRender = (f: string) =>
  relative(SRC, f).split(sep).slice(0, 3).join("/") === "lib/slides/render";
// P3A: the offline planner/experiment folders are the only other places allowed to mention render modules
// (slidePlanExperimentIsolation.test.ts restricts exactly which of their files may do so).
const inOfflineP3A = (f: string) =>
  ["lib/slides/planner", "lib/slides/experiments"].includes(
    relative(SRC, f).split(sep).slice(0, 3).join("/"),
  );

// P3B-2B.10A: exactly ONE named production facade may import the renderer (no directory or pattern exemption).
// tests/slidePlanFacade.test.ts pins what that file may and may not import.
const FACADE = "lib/slides/slidePlanFacade.ts";
const isFacade = (f: string) => relative(SRC, f).split(sep).join("/") === FACADE;

// P3B-2B.10C-A2c: exactly ONE named production service outside lib/slides may import the facade (no directory or
// pattern exemption). Its imports are pinned below and in slidePlanFacade.test.ts.
// P3B-2B.10C-A2e adds exactly ONE more named file (the approval service, which runs the production evaluator).
// A4-R1 adds exactly ONE more named file (the render service, the only code allowed to call the facade's renderer).
const RENDER_SERVICE = "modules/lessonPlans/slidePlans.render.service.ts";
const FACADE_SERVICES = [
  "modules/lessonPlans/slidePlans.write.service.ts",
  "modules/lessonPlans/slidePlans.approval.service.ts",
  // A4-R3-3 adds exactly ONE more named file: job-bound persistence of validated stage results (validator only).
  "modules/lessonPlans/slidePlans.stageResult.service.ts",
  RENDER_SERVICE,
];
// A4-R3-4A: slide_plan quote/job CREATION is NOT a fifth facade service. It is its own exempt file with its own, wider
// but still pinned import set (the facade for the script fingerprint, plus the pure, transport-free planner preflight
// for the R3-1 quote ceiling). It never renders, validates or persists plans; see the dedicated test below.
const JOB_CREATOR = "modules/generation/slidePlanGeneration.ts";
const isJobCreator = (f: string) => relative(SRC, f).split(sep).join("/") === JOB_CREATOR;
// A4-R3-4B: the OFFLINE execution module is the second exempt file, with its own pinned import set (see its test below).
const EXECUTOR = "modules/generation/slidePlanExecution.ts";
const isExecutor = (f: string) => relative(SRC, f).split(sep).join("/") === EXECUTOR;
// A4-R3-4C.5B: the PRODUCTION execution module is the third exempt file, with its own pinned import set (see its test below).
const PRODUCTION_EXECUTOR = "modules/generation/slidePlanProductionExecution.ts";
const isProductionExecutor = (f: string) => relative(SRC, f).split(sep).join("/") === PRODUCTION_EXECUTOR;
// A4-R3-4C.3 REMOVED the A4-R3-4C.2.5 exemption of the spend bindings: they now import only neutral modules (pinned below).
const isWriteService = (f: string) =>
  FACADE_SERVICES.includes(relative(SRC, f).split(sep).join("/"));

describe("P2 isolation", () => {
  it("scans a real source tree (guards against vacuous passes)", () => {
    expect(files.length).toBeGreaterThan(30);
    expect(files.some(inRender)).toBe(true);
  });
  it("only the render folder itself imports render modules", () => {
    const offenders = files.filter(
      (f) =>
        !inRender(f) &&
        !inOfflineP3A(f) &&
        !isFacade(f) &&
        /lib\/slides\/render|renderSlidePlanV2|evaluationFixtures/.test(readFileSync(f, "utf8")),
    );
    expect(offenders.map((f) => relative(SRC, f))).toEqual([]);
  });
  it("no production module outside lib/slides imports the Slide Plan code at all", () => {
    const offenders = files.filter(
      (f) =>
        !relative(SRC, f).startsWith(`lib${sep}slides${sep}`) &&
        !isWriteService(f) &&
        !isJobCreator(f) &&
        !isExecutor(f) &&
        !isProductionExecutor(f) &&
        /lib\/slides\/|slidePlanValidator|mockSlidePlanner/.test(readFileSync(f, "utf8")),
    );
    expect(offenders.map((f) => relative(SRC, f))).toEqual([]);
  });
  it("exactly the four named services are exempted, and each reaches Slide Plan code only through the facade", () => {
    const exempted = files.filter(isWriteService);
    expect(
      [
        ...new Set(
          exempted.map((f) => relative(SRC, f).split(sep).join("/").replace(/\.js$/, ".ts")),
        ),
      ].sort(),
    ).toEqual([...FACADE_SERVICES].sort());
    for (const f of exempted) {
      const code = stripComments(readFileSync(f, "utf8"));
      const slideSpecs = [...code.matchAll(/(?:from\s+|require\()\s*["']([^"']+)["']/g)]
        .map((m) => m[1]!)
        .filter((s) =>
          /lib\/slides|slidePlanValidator|mockSlidePlanner|render|planner|experiments/i.test(s),
        );
      expect(slideSpecs, relative(SRC, f)).toEqual(["../../lib/slides/slidePlanFacade"]);
      // only the render service renders (and only through the facade's function, never the renderer module itself);
      // creation never evaluates approval; approval never creates or validates plans
      const isRender = relative(SRC, f).split(sep).join("/") === RENDER_SERVICE;
      expect(code, relative(SRC, f)).not.toMatch(/renderSlidePlanV2/);
      if (isRender) expect(code).toMatch(/renderEditablePptx/);
      else expect(code, relative(SRC, f)).not.toMatch(/renderEditablePptx/);
      if (isRender) expect(code).not.toMatch(/validateAssembledPlan|createSlidePlanVersionIn/);
      if (/write\.service|stageResult\.service/.test(f))
        expect(code).not.toMatch(/evaluateAssembledPlanApproval/);
      if (/approval\.service/.test(f))
        expect(code).not.toMatch(/validateAssembledPlan|createSlidePlanVersionIn/);
    }
  });
  it("A4-R3-4A: the slide_plan job creator reaches slide code only through the facade, the pure preflight and a config type", () => {
    const f = files.find(isJobCreator)!;
    expect(f).toBeTruthy();
    const code = stripComments(readFileSync(f, "utf8"));
    const slideSpecs = [...code.matchAll(/(?:from\s+|require\()\s*["']([^"']+)["']/g)]
      .map((m) => m[1]!)
      .filter((s) => /lib\/slides|slidePlanValidator|mockSlidePlanner|render|planner|experiments/i.test(s))
      .sort();
    expect(slideSpecs).toEqual(
      [
        "../../lib/slides/slidePlanFacade",
        "../../lib/slides/planner/slidePlanStageAdapter",
        "../../lib/slides/planner/realPlannerConfig",
      ].sort(),
    );
    expect(code).not.toMatch(/renderSlidePlanV2|renderEditablePptx|validateAssembledPlan|createSlidePlanVersionIn|evaluateAssembledPlanApproval/);
    expect(code).not.toMatch(/runSlidePlanStage|createClaudeMessagesTransport|createRealClaudeAdapter|createExperimentalAuthorization/);
  });
  it("A4-R3-4B: the offline execution module reaches slide code only through the stage adapter, quote ceiling and config types, plus R3-3 persistence", () => {
    const f = files.find(isExecutor)!;
    expect(f).toBeTruthy();
    const code = stripComments(readFileSync(f, "utf8"));
    const specs = [...code.matchAll(/(?:from\s+|require\()\s*["']([^"']+)["']/g)]
      .map((m) => m[1]!)
      .filter((s) => /lib\/slides|slidePlanValidator|mockSlidePlanner|render|planner|experiments|lessonPlans/i.test(s))
      .sort();
    expect(specs).toEqual(
      [
        "../../lib/slides/planner/quoteCeiling",
        "../../lib/slides/planner/realClaudeAdapter",
        "../../lib/slides/planner/realPlannerConfig",
        "../../lib/slides/planner/slidePlanStageAdapter",
        "../lessonPlans/slidePlans.stageResult.service",
      ].sort(),
    );
    expect(code).not.toMatch(/renderSlidePlanV2|renderEditablePptx|validateAssembledPlan|createSlidePlanVersionIn|evaluateAssembledPlanApproval/);
    expect(code).not.toMatch(/createClaudeMessagesTransport|createRealClaudeAdapter|createExperimentalAuthorization/);
  });
  it("A4-R3-4C.5B: the production execution module reaches slide code only through pure planner processing and the stage adapter's result mapping; never the legacy transport, authorization or SDK", () => {
    const f = files.find(isProductionExecutor)!;
    expect(f).toBeTruthy();
    const code = stripComments(readFileSync(f, "utf8"));
    const specs = [...code.matchAll(/(?:from\s+|require\()\s*["']([^"']+)["']/g)]
      .map((m) => m[1]!)
      .filter((s) => /lib\/slides|slidePlanValidator|mockSlidePlanner|render|planner|experiments|lessonPlans/i.test(s))
      .sort();
    expect(specs).toEqual(
      [
        "../../lib/slides/planner/offlineClaudeAdapter",
        "../../lib/slides/planner/offlinePlanningPipeline",
        "../../lib/slides/planner/realClaudeAdapter",
        "../../lib/slides/planner/realPlanningPipeline",
        "../../lib/slides/planner/sentenceIndexer",
        "../../lib/slides/planner/slidePlanDraftSchema",
        "../../lib/slides/planner/slidePlanPrompt",
        "../../lib/slides/planner/slidePlanStageAdapter",
      ].sort(),
    );
    expect(code).not.toMatch(/runSlidePlanStage|createClaudeMessagesTransport|createRealClaudeAdapter|createExperimentalAuthorization|@anthropic-ai\/sdk|authorizedClaudeTransport/);
  });
  it("A4-R3-4C.3: the spend bindings reach only the neutral verified-model registry and snapshot parser; no spend, availability or neutral module contains slide code references", () => {
    const f = files.find((x) => relative(SRC, x).split(sep).join("/") === "modules/providerSpend/slidePlanSpendBindings.ts")!;
    expect(f).toBeTruthy();
    const code = stripComments(readFileSync(f, "utf8"));
    const specs = [...code.matchAll(/(?:from\s+|require\()\s*["']([^"']+)["']/g)]
      .map((m) => m[1]!)
      .filter((s) => /lib\/slides|slidePlanValidator|mockSlidePlanner|render|planner|experiments|lessonPlans|generation|providerModels/i.test(s))
      .sort();
    expect(specs).toEqual(["../../lib/providerModels/verifiedModels", "../generation/slidePlanSnapshot"].sort());
    const named = /import\s*\{([^}]*)\}\s*from\s*"\.\.\/generation\/slidePlanSnapshot"/.exec(code);
    expect(named?.[1]?.split(",").map((x) => x.trim()).filter(Boolean)).toEqual(["parseSlidePlanSnapshotV2"]);
    expect(code).not.toMatch(/renderSlidePlanV2|renderEditablePptx|validateAssembledPlan|createSlidePlanVersionIn|evaluateAssembledPlanApproval/);
    expect(code).not.toMatch(/createClaudeMessagesTransport|createRealClaudeAdapter|createExperimentalAuthorization|checkAuthorization|runSlidePlanStage|installSlidePlanOfflineRuntimeForTests|runSlidePlanExecution/);
    const guarded = files.filter((x) => isGuardedDir(relative(SRC, x).split(sep).join("/")));
    // Explicit mandatory floor (not an allowlist: every other file in these directories is scanned as well). The earlier magic
    // minimum of 13 was a miscount: 8 provider-spend + 3 availability + 1 registry = 12; the two neutral generation modules are
    // checked by name below.
    expect(
      coverageGaps(files.map((x) => relative(SRC, x).split(sep).join("/")), MANDATORY_GUARDED),
      "mandatory protected files missing from the tree or not scanned",
    ).toEqual({ missing: [], unselected: [] });
    expect(guarded.length).toBeGreaterThanOrEqual(MANDATORY_GUARDED.length);
    for (const g of guarded)
      expect(/lib\/slides\/|slidePlanValidator|mockSlidePlanner|\/planner\/|experiments\//.test(readFileSync(g, "utf8")), relative(SRC, g)).toBe(false);
    for (const n of ["slidePlanSnapshot.ts", "slidePlanGenerationSettings.ts"]) {
      const t = readFileSync(join(SRC, "modules", "generation", n), "utf8");
      expect(/lib\/slides\/|slidePlanValidator|mockSlidePlanner|\/planner\/|experiments\//.test(t), n).toBe(false);
    }
  });
  it("A4-R3-4C.3.3: the guarded-directory coverage check detects a missing or omitted mandatory file and still selects newly added modules", () => {
    expect(coverageGaps(MANDATORY_GUARDED.slice(1), MANDATORY_GUARDED).missing).toEqual([MANDATORY_GUARDED[0]]);
    expect(coverageGaps([...MANDATORY_GUARDED], MANDATORY_GUARDED, (p) => isGuardedDir(p) && !p.endsWith("time.ts")).unselected).toEqual(["modules/providerSpend/providerSpend.time.ts"]);
    for (const added of ["modules/providerSpend/new.ts", "modules/slidePlanAvailability/new.ts", "lib/providerModels/new.ts", "modules\\providerSpend\\new.ts"]) expect(isGuardedDir(added), added).toBe(true);
    for (const other of ["modules/generation/slidePlanGeneration.ts", "modules/billing/x.ts"]) expect(isGuardedDir(other), other).toBe(false);
    // a textual slide reference in a newly added guarded file is flagged by the same expression the real-tree test uses
    expect(/lib\/slides\/|slidePlanValidator|mockSlidePlanner|\/planner\/|experiments\//.test('import x from "../../lib/slides/planner/y";')).toBe(true);
  });
  it("the existing slide service, routes, providers and media code do not reference Slide Plan v2", () => {
    const watched = files.filter((f) =>
      /modules\/slides|providers\/(ai|presentation)|lib\/video|modules\/(audio|voice|video)/.test(
        f.split(sep).join("/"),
      ),
    );
    expect(watched.length).toBeGreaterThan(5);
    for (const f of watched)
      expect(
        /slidePlan|SlidePlan|renderSlidePlanV2|lib\/slides/.test(
          stripComments(readFileSync(f, "utf8")),
        ),
        relative(SRC, f),
      ).toBe(false);
  });
  it("render modules do not touch Prisma, the network, env or the existing PptxGenJS provider (code, not comments)", () => {
    for (const f of files.filter(inRender)) {
      const code = stripComments(readFileSync(f, "utf8"));
      expect(
        /prisma|fetch\(|https?:\/\/|process\.env|pptxgenjsProvider|slides\.service|anthropic|gamma/i.test(
          code,
        ),
        relative(SRC, f),
      ).toBe(false);
    }
  });
  it("the v1 contracts used by Claude generation and editing still have no plan", () => {
    expect(Object.keys(slideCoreSchema.shape).sort()).toEqual([
      "bullets",
      "id",
      "layout",
      "mapping",
      "notes",
      "order",
      "subtitle",
      "title",
      "visual",
    ]);
    expect(
      JSON.stringify(zodToJsonSchema(slideDeckAiOutputSchema as never, "stage_output")),
    ).not.toContain("planVersion");
    const edited = editSlideDeckInputSchema.parse({
      slides: [
        {
          id: "a",
          order: 1,
          title: "t",
          mapping: { scriptVersionId: "v", scriptSectionId: "s" },
          plan: { x: 1 },
        },
      ],
    });
    expect(JSON.stringify(edited)).not.toContain("plan");
  });
});
