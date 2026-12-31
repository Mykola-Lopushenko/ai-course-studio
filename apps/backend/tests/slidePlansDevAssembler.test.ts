import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { slideSchema } from "@ai-course-builder/shared";
import {
  buildPlanReviewItems,
  fingerprintScript,
  renderEditablePptx,
  validateAssembledPlan,
} from "../src/lib/slides/slidePlanFacade";
import { mockApprovedScript } from "../src/lib/slides/mockSlidePlanner";
import {
  assembleDevSlidePlan,
  DEV_ASSEMBLER_VERSION,
  layoutIntentForCards,
  SlidePlanDevAssemblyError,
  type DevAssemblerScript,
} from "../src/modules/lessonPlans/slidePlans.devAssembler";
import { buildApprovedScriptInput } from "../src/modules/lessonPlans/slidePlans.write.service";

/**
 * P3B-2B.10C-A3c. The development assembler against the REAL production validator (through the facade). Synthetic
 * scripts only; the section ids below are deliberately not the fixture's.
 */
const customScript = (): DevAssemblerScript => ({
  scriptVersionId: "sv-custom-9",
  sections: [
    {
      id: "intro-x",
      heading: "Welcome to Pricing",
      content: "This lesson explains how we price courses. Pricing depends on length and depth.",
    },
    {
      id: "sec-9",
      heading: "Why length matters",
      content:
        "Longer courses cost more to produce. Each extra hour adds narration and video costs. We pass the cost through at a fair margin.",
    },
    {
      id: "sec-10",
      heading: "Depth and review",
      content: "Deeper courses need more review. Review catches mistakes before learners do.",
    },
  ],
});
const failure = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return e as Error & { code?: string; status?: number };
  }
  return null;
};
const sectionText = (s: { heading: string; content: string }) => `${s.heading}\n${s.content}`;

describe("faithfulness to the approved script", () => {
  it("uses the script's own section ids and version id, never fixed ones", () => {
    const script = customScript();
    const slides = assembleDevSlidePlan(script);
    const ids = new Set(script.sections.map((s) => s.id));
    for (const s of slides) {
      expect(ids.has(s.mapping.scriptSectionId)).toBe(true);
      expect([s.mapping.scriptVersionId, s.plan?.scriptVersionId]).toEqual([
        "sv-custom-9",
        "sv-custom-9",
      ]);
      for (const ref of [
        ...(s.plan?.title.sources ?? []),
        ...(s.plan?.elements ?? []).flatMap((e) => e.sources ?? []),
        ...(s.plan?.narration ?? []).map((n) => ({ sectionId: n.sectionId })),
      ])
        expect(ids.has(ref.sectionId)).toBe(true);
    }
    expect(JSON.stringify(slides)).not.toMatch(/card-\d|script-v1/);
  });
  it("copies every visible string verbatim from the section it cites, exactly once there", () => {
    for (const script of [customScript(), mockApprovedScript() as DevAssemblerScript]) {
      const byId = new Map(script.sections.map((s) => [s.id, s]));
      for (const s of assembleDevSlidePlan(script)) {
        const refs = [
          { text: s.plan?.title.text, sources: s.plan?.title.sources ?? [] },
          ...(s.plan?.elements ?? []).map((e) => ({
            text: e.text ?? "",
            sources: e.sources ?? [],
          })),
        ];
        for (const r of refs) {
          expect(r.sources).toHaveLength(1);
          const section = byId.get(r.sources[0]!.sectionId)!;
          expect(r.sources[0]!.quote).toBe(r.text);
          const hay = sectionText(section);
          expect(hay.split(r.text ?? "").length - 1).toBe(1);
        }
      }
    }
  });
  it("invents no content: no paraphrase, summary, notes or extra relation kinds", () => {
    const slides = assembleDevSlidePlan(customScript());
    for (const s of slides) {
      expect(s.plan?.elements.every((e) => e.provenance === "exact-quote")).toBe(true);
      expect(s.plan?.speakerNotes).toEqual({ mode: "approved-script-excerpt" });
      for (const r of s.plan?.relations ?? []) expect(r.type).toBe("juxtaposition");
    }
  });
  it("produces schema-valid slides and is deterministic", () => {
    const a = assembleDevSlidePlan(customScript());
    expect(JSON.stringify(a)).toBe(JSON.stringify(assembleDevSlidePlan(customScript())));
    for (const s of a) expect(slideSchema.safeParse(s).success).toBe(true);
    expect(a.map((s) => s.order)).toEqual(a.map((_, i) => i + 1));
  });
  it("does not mutate the script it is given", () => {
    const script = customScript();
    const before = JSON.stringify(script);
    assembleDevSlidePlan(script);
    expect(JSON.stringify(script)).toBe(before);
  });
});

describe("through the real validator", () => {
  it("is never FAIL for real scripts, and reports review items honestly rather than a fabricated PASS", () => {
    const script = customScript();
    const v = validateAssembledPlan(assembleDevSlidePlan(script), script);
    expect(v.state).toBe("NEEDS_HUMAN_REVIEW");
    expect(v.reviewItems.length).toBeGreaterThan(0);
    expect(v.items.every((i) => i.state !== "FAIL")).toBe(true);
    const mock = mockApprovedScript() as DevAssemblerScript;
    expect(validateAssembledPlan(assembleDevSlidePlan(mock), mock).state).toBe(
      "NEEDS_HUMAN_REVIEW",
    );
  });
  it("a single-section script gives a PASS deck with nothing to review (the zero-item path)", () => {
    const script: DevAssemblerScript = {
      scriptVersionId: "sv-one",
      sections: [{ id: "only", heading: "One section", content: "Only one body sentence here." }],
    };
    const slides = assembleDevSlidePlan(script);
    expect(slides).toHaveLength(1);
    const v = validateAssembledPlan(slides, script);
    expect([v.state, v.reviewItems.length]).toEqual(["PASS", 0]);
  });
  it("works with legacy sections that only have the section-<n> fallback ids", () => {
    const built = buildApprovedScriptInput("sv-legacy", {
      sections: [
        { heading: "First part", content: "Alpha is described here. Beta follows it." },
        { heading: "Second part", content: "Gamma is described here. Delta follows it." },
      ],
    });
    const script: DevAssemblerScript = {
      scriptVersionId: built.scriptVersionId,
      sections: built.sections.map((s) => ({
        id: s.id as string,
        heading: s.heading,
        content: s.content,
      })),
    };
    const slides = assembleDevSlidePlan(script);
    expect(slides.map((s) => s.mapping.scriptSectionId)).toEqual(["section-1", "section-2"]);
    expect(validateAssembledPlan(slides, script).state).not.toBe("FAIL");
  });
});

describe("unsuitable and large scripts", () => {
  it("refuses a script with a section whose heading is not a unique quote instead of citing ambiguous text", () => {
    const script: DevAssemblerScript = {
      scriptVersionId: "sv-dup",
      sections: [
        { id: "a", heading: "Overview", content: "Overview of the whole course is given here." },
        { id: "c", heading: "Quality", content: "Checks run before release." },
      ],
    };
    const e = failure(() => assembleDevSlidePlan(script));
    expect([e?.code, e?.status]).toEqual(["SCRIPT_UNSUITABLE", 409]);
  });
  it("returns a clear 409 domain error when no section can support a faithful plan", () => {
    for (const sections of [
      [],
      [{ id: "a", heading: "", content: "   " }],
      [{ id: "a", heading: "Same", content: "Same Same" }],
    ]) {
      const e = failure(() => assembleDevSlidePlan({ scriptVersionId: "sv", sections }));
      expect(e instanceof SlidePlanDevAssemblyError).toBe(true);
      expect([e?.name, e?.code, e?.status]).toEqual([
        "SlidePlanDevAssemblyError",
        "SCRIPT_UNSUITABLE",
        409,
      ]);
    }
  });
  it("stays within nine slides and the validator's density limits for the largest supported script", () => {
    const sections = Array.from({ length: 9 }, (_, i) => ({
      id: `sec-${i + 1}`,
      heading: `Heading number ${i + 1}`,
      content: `First point ${i + 1} is made here. Second point ${i + 1} is made here. Third point ${i + 1} is made here. Fourth point ${i + 1} is made here.`,
    }));
    const script = { scriptVersionId: "sv-big", sections };
    const slides = assembleDevSlidePlan(script);
    expect(slides.length).toBeLessThanOrEqual(9);
    const v = validateAssembledPlan(slides, script);
    expect(v.state).not.toBe("FAIL");
    expect(v.warnings).toEqual([]);
  });
  it("refuses a script with more sections than it can cover rather than creating a failing plan", () => {
    const sections = Array.from({ length: 14 }, (_, i) => ({
      id: `sec-${i + 1}`,
      heading: `Heading number ${i + 1}`,
      content: `Point ${i + 1} is made here.`,
    }));
    const e = failure(() => assembleDevSlidePlan({ scriptVersionId: "sv-huge", sections }));
    expect([e?.code, e?.status]).toEqual(["SCRIPT_UNSUITABLE", 409]);
  });
  it("labels the provenance of a dev deck", () => {
    expect(DEV_ASSEMBLER_VERSION).toMatch(/^dev-mock-assembler-/);
  });
});

describe("isolation", () => {
  it("is pure: shared types and the error class only, no engine, database, provider, billing or environment", () => {
    const src = readFileSync(
      join(__dirname, "..", "src", "modules", "lessonPlans", "slidePlans.devAssembler.ts"),
      "utf8",
    )
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");
    const specs = [...src.matchAll(/from\s+["']([^"']+)["']/g)].map((m) => m[1]).sort();
    expect(specs).toEqual(["../../middleware/errorHandler", "@ai-course-builder/shared"]);
    expect(src).not.toMatch(
      /prisma|process\.env|fetch\(|billing|credit|anthropic|gamma|openai|render|Math\.random|Date\./i,
    );
  });
});

/**
 * P3B-2B.10C-A3e. A manually edited approved script stores `sections: []` and only its narration in `content`.
 * v1 slides treat that as one section "section-1"; Slide Plan v2 must do the same without inventing a heading.
 */
const EDITED_NARRATION =
  "Pricing depends on two things. Course length drives production cost.\nDepth drives review effort.  We pass costs through at a fair margin. Learners see one clear price.\n";
const editedScript = (): DevAssemblerScript => {
  const built = buildApprovedScriptInput("sv-edited", { content: EDITED_NARRATION, sections: [] });
  return {
    scriptVersionId: built.scriptVersionId,
    sections: built.sections.map((x) => ({
      id: x.id as string,
      heading: x.heading,
      content: x.content,
    })),
  };
};

describe("manually edited script without stored sections (adapter)", () => {
  it("synthesizes exactly one section-1 with an empty heading and byte-identical narration", () => {
    for (const contentJson of [
      { content: EDITED_NARRATION, sections: [] },
      { content: EDITED_NARRATION },
      { content: EDITED_NARRATION, sections: null },
    ]) {
      const built = buildApprovedScriptInput("sv-e", contentJson);
      expect(built.scriptVersionId).toBe("sv-e");
      expect(built.sections).toEqual([{ id: "section-1", heading: "", content: EDITED_NARRATION }]);
      expect(built.sections[0]!.content).toBe(EDITED_NARRATION); // not trimmed, normalised or re-wrapped
    }
  });
  it("still refuses blank narration, a malformed sections value, malformed sections and duplicate ids", () => {
    const code = (v: unknown) => failure(() => buildApprovedScriptInput("sv", v))?.code;
    expect(code({ content: "   \n", sections: [] })).toBe("SCRIPT_INVALID");
    expect(code({ sections: [] })).toBe("SCRIPT_INVALID");
    expect(code({ content: 5, sections: [] })).toBe("SCRIPT_INVALID");
    expect(code({ content: "text", sections: "not-an-array" })).toBe("SCRIPT_INVALID");
    expect(code({ content: "text", sections: [{ heading: 1 }] })).toBe("SCRIPT_INVALID");
    expect(
      code({
        sections: [
          { id: "a", heading: "h", content: "c" },
          { id: "a", heading: "h2", content: "c2" },
        ],
      }),
    ).toBe("SCRIPT_INVALID");
    expect(code(null)).toBe("SCRIPT_INVALID");
  });
  it("uses the same id the v1 slide service gives this shape, and v1 code is untouched by this adapter", () => {
    const v1 = readFileSync(
      join(__dirname, "..", "src", "modules", "slides", "slides.service.ts"),
      "utf8",
    );
    expect(v1).toContain('id: "section-1"'); // v1's synthetic single section for sections: []
    expect(v1).not.toMatch(/buildApprovedScriptInput|slidePlans/); // v1 does not depend on the new adapter
  });
  it("leaves scripts that do have sections exactly as before (their narration field is ignored)", () => {
    const built = buildApprovedScriptInput("sv", {
      content: "ignored",
      sections: [{ heading: "H", content: "C" }],
    });
    expect(built.sections).toEqual([{ id: "section-1", heading: "H", content: "C" }]);
  });
  it("has a stable script fingerprint that changes only when the narration changes", () => {
    const a = fingerprintScript(
      buildApprovedScriptInput("sv", { content: EDITED_NARRATION, sections: [] }),
    );
    const b = fingerprintScript(buildApprovedScriptInput("sv", { content: EDITED_NARRATION }));
    const c = fingerprintScript(
      buildApprovedScriptInput("sv", { content: `${EDITED_NARRATION}x`, sections: [] }),
    );
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });
});

describe("manually edited script without stored sections (assembler)", () => {
  it("builds one slide from exact, unique quotes of the narration and cites section-1", () => {
    const script = editedScript();
    const slides = assembleDevSlidePlan(script);
    expect(slides).toHaveLength(1);
    const slide = slides[0]!;
    expect(slideSchema.safeParse(slide).success).toBe(true);
    expect(slide.mapping).toEqual({ scriptVersionId: "sv-edited", scriptSectionId: "section-1" });
    const narration = script.sections[0]!.content;
    const quotes = [slide.plan?.title.text, ...(slide.plan?.elements ?? []).map((e) => e.text)].map(
      (q) => q ?? "",
    );
    expect(quotes[0]).toBe("Pricing depends on two things.");
    for (const q of quotes) {
      expect(q).not.toBe("");
      expect(narration.split(q).length - 1).toBe(1);
    }
    const refs = [
      ...(slide.plan?.title.sources ?? []),
      ...(slide.plan?.elements ?? []).flatMap((e) => e.sources ?? []),
    ];
    for (const r of refs) {
      expect(r.sectionId).toBe("section-1");
      expect(narration.includes(r.quote)).toBe(true);
    }
    expect(new Set(quotes).size).toBe(quotes.length); // the title is not repeated as a card
    expect(slide.plan?.narration).toEqual([{ sectionId: "section-1", mode: "section-body" }]);
  });
  it("passes the real validator without FAIL or density warnings and keeps the review workflow", () => {
    const script = editedScript();
    const slides = assembleDevSlidePlan(script);
    const v = validateAssembledPlan(slides, script);
    expect(v.state).toBe("NEEDS_HUMAN_REVIEW"); // two or more cards => a declared juxtaposition, via the validator
    expect(v.items.filter((i) => i.state === "FAIL")).toEqual([]);
    expect(v.warnings).toEqual([]);
    expect(v.reviewItems.length).toBeGreaterThan(0);
    expect(v.items.some((i) => i.check === "relation-juxtaposition")).toBe(true);
  });
  it("is deterministic and does not mutate its input", () => {
    const script = editedScript();
    const before = JSON.stringify(script);
    expect(JSON.stringify(assembleDevSlidePlan(script))).toBe(
      JSON.stringify(assembleDevSlidePlan(script)),
    );
    expect(JSON.stringify(script)).toBe(before);
  });
  it("a one-sentence narration gives a title-only slide that the validator accepts without review", () => {
    const script: DevAssemblerScript = {
      scriptVersionId: "sv-one",
      sections: [{ id: "section-1", heading: "", content: "Only one sentence here." }],
    };
    const slides = assembleDevSlidePlan(script);
    expect(slides[0]!.plan?.elements).toEqual([]);
    const v = validateAssembledPlan(slides, script);
    expect([v.state, v.reviewItems.length]).toEqual(["PASS", 0]);
  });
  it("never uses a repeated or over-long sentence as a title and refuses when none qualifies", () => {
    const repeated: DevAssemblerScript = {
      scriptVersionId: "sv-r",
      sections: [{ id: "section-1", heading: "", content: "Same words. Same words." }],
    };
    const long = `${Array.from({ length: 30 }, (_, i) => `word${i}`).join(" ")}.`;
    const tooLong: DevAssemblerScript = {
      scriptVersionId: "sv-l",
      sections: [{ id: "section-1", heading: "", content: long }],
    };
    for (const sc of [repeated, tooLong]) {
      const e = failure(() => assembleDevSlidePlan(sc));
      expect([e?.code, e?.status]).toEqual(["SCRIPT_UNSUITABLE", 409]);
    }
  });
  it("does not relax the rule for multi-section scripts with an empty heading", () => {
    const e = failure(() =>
      assembleDevSlidePlan({
        scriptVersionId: "sv-m",
        sections: [
          { id: "a", heading: "", content: "Body without a heading." },
          { id: "b", heading: "Real heading", content: "Body of the second part." },
        ],
      }),
    );
    expect([e?.code, e?.status]).toEqual(["SCRIPT_UNSUITABLE", 409]);
  });
});

/**
 * Regression (A4-R2 browser finding): the assembler labelled card-only slides "cards-and-steps", a layout that needs
 * exactly two cards AND one to four process-steps. The production STRICT render therefore refused every dev fixture
 * ("layout-content-mismatch"). These tests run the REAL assembler, validator, approval gate and renderer.
 */
describe("dev-assembled plans render in STRICT mode (layout intent matches the content)", () => {
  const trusted = (slides: unknown, script: DevAssemblerScript) => {
    const input = { scriptVersionId: script.scriptVersionId, sections: script.sections };
    return buildPlanReviewItems(slides, input as never).map((it) => ({
      reviewItemId: it.id,
      fingerprint: it.fingerprint,
      decision: "approved" as const,
      reviewerId: "reviewer-1",
      decidedAt: "2026-01-01T00:00:00.000Z",
      scriptVersionId: script.scriptVersionId,
    }));
  };
  const strictRender = (script: DevAssemblerScript) => {
    const slides = assembleDevSlidePlan(script);
    return {
      slides,
      run: (decisions = trusted(slides, script)) =>
        renderEditablePptx({ slides, script: script as never, mode: "strict", decisions }),
    };
  };
  const edited = (content: string): DevAssemblerScript => ({
    scriptVersionId: "sv-edited",
    sections: [{ id: "section-1", heading: "", content }],
  });
  const FIVE =
    "Welcome to the lesson. Pricing is about value. Value comes from outcomes. Outcomes guide the price you set. Customers pay for results.";

  it("renders the exact reported shape: manually edited script, one slide, three exact-quote cards, one juxtaposition", async () => {
    const { slides, run } = strictRender(edited(FIVE));
    const plan = (
      slides[0] as {
        plan: {
          layoutIntent: string;
          elements: { type: string; text: string }[];
          relations: { type: string }[];
        };
      }
    ).plan;
    expect(plan.elements.map((e) => e.type)).toEqual(["card", "card", "card"]);
    expect(plan.relations.map((r) => r.type)).toEqual(["juxtaposition"]);
    expect(plan.layoutIntent).toBe("three-card-overview");
    const r = await run();
    expect([r.success, r.status, r.approvalEstablished]).toEqual([true, "rendered", true]);
    expect(r.diagnostics.filter((d) => d.severity === "blocking")).toEqual([]);
    expect(r.slideCount).toBe(1);
    expect(r.buffer?.subarray(0, 2).toString("latin1")).toBe("PK");
    // order and the declared relationship survive into the render manifest
    const m = r.manifest!.slides[0]!;
    expect(JSON.stringify(m)).toContain("juxtaposition");
  });

  it("renders every card count the assembler can produce (0, 1, 2 and 3 cards) with a layout that holds them", async () => {
    const scripts: [number, string][] = [
      [0, "Only one sentence here."],
      [1, "A short title here. One supporting sentence follows."],
      [2, "A short title here. First supporting sentence. Second supporting sentence."],
      [3, FIVE],
    ];
    for (const [cards, content] of scripts) {
      const { slides, run } = strictRender(edited(content));
      const plan = (slides[0] as { plan: { elements: unknown[]; layoutIntent: string } }).plan;
      expect(plan.elements).toHaveLength(cards);
      expect(plan.layoutIntent).toBe(layoutIntentForCards(cards));
      const r = await run();
      expect([cards, r.success, r.status]).toEqual([cards, true, "rendered"]);
    }
  });

  it("renders multi-section dev decks (title slide plus content slides) in STRICT mode", async () => {
    const script = customScript();
    const { slides, run } = strictRender(script);
    const r = await run();
    expect([r.success, r.status, r.slideCount]).toEqual([true, "rendered", slides.length]);
  });

  it("keeps STRICT fidelity: a plan whose layout cannot hold its content is still refused, never repaired or truncated", async () => {
    const script = edited(FIVE);
    const slides = JSON.parse(JSON.stringify(assembleDevSlidePlan(script)));
    slides[0].plan.layoutIntent = "cards-and-steps"; // the old, wrong label: 3 cards and no process-steps
    const r = await renderEditablePptx({
      slides,
      script: script as never,
      mode: "strict",
      decisions: trusted(slides, script),
    });
    expect([r.success, r.status, r.buffer]).toEqual([false, "blocked", null]);
    expect(
      r.diagnostics.some((d) => d.code === "layout-content-mismatch" && d.severity === "blocking"),
    ).toBe(true);
    slides[0].plan.layoutIntent = "no-such-layout";
    const unknown = await renderEditablePptx({
      slides,
      script: script as never,
      mode: "strict",
      decisions: trusted(slides, script),
    });
    expect(unknown.success).toBe(false);
    expect(unknown.diagnostics.some((d) => d.code === "unsupported-layout")).toBe(true);
  });

  it("still refuses to render without the trusted approvals", async () => {
    const { run } = strictRender(edited(FIVE));
    const r = await run([]);
    expect([r.success, r.status, r.approvalEstablished]).toEqual([false, "blocked", false]);
  });
});
