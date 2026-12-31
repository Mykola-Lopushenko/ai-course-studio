import type { PlanVisualElement, Slide, SlidePlan } from "@ai-course-builder/shared";
import type { ApprovedScriptInput } from "./sourceSpanResolver";

/**
 * Pre-15C Milestone P1. ISOLATED, DETERMINISTIC MOCK PLANNER. MOCK-ONLY.
 *
 * - It does NOT call Claude, Gamma, OpenAI or any network service, and is NOT wired into any live flow.
 * - It does not replace or touch the existing mock slide provider (mockProvider.ts).
 * - Its output is fixture data hand-written over the 4-card approved-script fixture below. It demonstrates the
 *   contract and exercises the validator; it says nothing about how a real planner would behave.
 * - Every function returns fresh objects, so callers/tests may mutate results freely.
 */

export const MOCK_SCRIPT_VERSION_ID = "script-v1";

export const mockApprovedScript = (): ApprovedScriptInput => ({
  scriptVersionId: MOCK_SCRIPT_VERSION_ID,
  sections: [
    {
      id: "card-1",
      heading: "Three Practical Ways Small Businesses Can Use AI to Improve Customer Communication",
      content: "",
    },
    {
      id: "card-2",
      heading: "Draft faster replies",
      content:
        "An AI assistant can turn a few bullet points into a clear, friendly email in seconds. You still review the message, but the blank page disappears. Teams often reuse the best drafts as templates.",
    },
    {
      id: "card-3",
      heading: "Keep your tone consistent",
      content:
        "Customers notice when messages sound different from person to person. Give the AI two or three examples of your best replies and ask it to match that voice. This keeps every message on brand.",
    },
    {
      id: "card-4",
      heading: "Spot common questions",
      content:
        "Reading a month of customer messages shows what people ask again and again. AI can group them into themes. Each theme becomes a short FAQ answer you write once and reuse.",
    },
  ],
});

type Prov = PlanVisualElement["provenance"];
type Rel = NonNullable<SlidePlan["relations"]>[number];

const src = (sectionId: string, quote: string) => ({ sectionId, quote });

function el(
  id: string,
  type: PlanVisualElement["type"],
  text: string,
  provenance: Prov,
  sectionId: string,
  quotes: string[],
  readingOrder?: number,
): PlanVisualElement {
  return {
    id,
    type,
    text,
    provenance,
    sources: quotes.map((q) => src(sectionId, q)),
    ...(readingOrder !== undefined ? { readingOrder } : {}),
  };
}
const deco = (id: string, shape: string): PlanVisualElement => ({
  id,
  type: "decorative-shape",
  provenance: "decorative-non-text",
  shape,
});
const rel = (
  id: string,
  type: Rel["type"],
  from: string,
  to: string,
  sectionId?: string,
  support?: string,
): Rel => ({
  id,
  type,
  from,
  to,
  ...(sectionId && support ? { support: [src(sectionId, support)] } : {}),
});

function slide(
  order: number,
  sectionId: string,
  title: string,
  layoutIntent: string,
  elements: PlanVisualElement[],
  relations: Rel[],
  narrate: boolean,
): Slide {
  const plan: SlidePlan = {
    planVersion: "2.0",
    scriptVersionId: MOCK_SCRIPT_VERSION_ID,
    layoutIntent,
    title: { text: title, provenance: "exact-quote", sources: [src(sectionId, title)] },
    elements,
    ...(relations.length ? { relations } : {}),
    ...(narrate ? { narration: [{ sectionId, mode: "section-body" as const }] } : {}),
    speakerNotes: { mode: "approved-script-excerpt" },
  };
  return {
    id: `slide-${order}`,
    order,
    title,
    mapping: { scriptVersionId: MOCK_SCRIPT_VERSION_ID, scriptSectionId: sectionId },
    plan,
  };
}

const titleSlide = (): Slide =>
  slide(
    1,
    "card-1",
    "Three Practical Ways Small Businesses Can Use AI to Improve Customer Communication",
    "title-agenda",
    [
      el(
        "a1",
        "agenda-chip",
        "Draft faster replies",
        "exact-quote",
        "card-2",
        ["Draft faster replies"],
        1,
      ),
      el(
        "a2",
        "agenda-chip",
        "Keep your tone consistent",
        "exact-quote",
        "card-3",
        ["Keep your tone consistent"],
        2,
      ),
      el(
        "a3",
        "agenda-chip",
        "Spot common questions",
        "exact-quote",
        "card-4",
        ["Spot common questions"],
        3,
      ),
    ],
    [],
    false,
  );

/** Case A: every visible string is an exact, unique quote of the approved script. */
export function mockPlanCaseA(): Slide[] {
  return [
    titleSlide(),
    slide(
      2,
      "card-2",
      "Draft faster replies",
      "process-flow",
      [
        el(
          "s1",
          "process-step",
          "a few bullet points",
          "exact-quote",
          "card-2",
          ["a few bullet points"],
          1,
        ),
        el(
          "s2",
          "process-step",
          "a clear, friendly email",
          "exact-quote",
          "card-2",
          ["a clear, friendly email"],
          2,
        ),
        el("s3", "process-step", "in seconds", "exact-quote", "card-2", ["in seconds"], 3),
        el(
          "kp",
          "key-phrase",
          "the blank page disappears",
          "exact-quote",
          "card-2",
          ["the blank page disappears"],
          4,
        ),
        el(
          "co",
          "callout",
          "Teams often reuse the best drafts as templates.",
          "exact-quote",
          "card-2",
          ["Teams often reuse the best drafts as templates."],
          5,
        ),
        deco("d1", "document+arrow"),
      ],
      [
        rel("r1", "sequence", "s1", "s2", "card-2", "bullet points into a clear, friendly email"),
        rel("r2", "sequence", "s2", "s3", "card-2", "friendly email in seconds"),
      ],
      true,
    ),
    slide(
      3,
      "card-3",
      "Keep your tone consistent",
      "cards-and-steps",
      [
        // visual layout puts the steps first and the cards second: differs from script order on purpose (reading-order review item)
        el(
          "p1",
          "process-step",
          "Give the AI two or three examples of your best replies",
          "exact-quote",
          "card-3",
          ["Give the AI two or three examples of your best replies"],
          1,
        ),
        el(
          "p2",
          "process-step",
          "ask it to match that voice",
          "exact-quote",
          "card-3",
          ["ask it to match that voice"],
          2,
        ),
        el(
          "c1",
          "card",
          "Customers notice when messages sound different from person to person.",
          "exact-quote",
          "card-3",
          ["Customers notice when messages sound different from person to person."],
          3,
        ),
        el(
          "c2",
          "card",
          "This keeps every message on brand.",
          "exact-quote",
          "card-3",
          ["This keeps every message on brand."],
          4,
        ),
        deco("d1", "circle"),
      ],
      [
        rel("r1", "juxtaposition", "c1", "c2"),
        rel(
          "r2",
          "sequence",
          "p1",
          "p2",
          "card-3",
          "examples of your best replies and ask it to match that voice",
        ),
      ],
      true,
    ),
    slide(
      4,
      "card-4",
      "Spot common questions",
      "process-flow",
      [
        el(
          "co",
          "callout",
          "shows what people ask again and again",
          "exact-quote",
          "card-4",
          ["shows what people ask again and again"],
          1,
        ),
        el(
          "t1",
          "process-step",
          "Reading a month of customer messages",
          "exact-quote",
          "card-4",
          ["Reading a month of customer messages"],
          2,
        ),
        el(
          "t2",
          "process-step",
          "AI can group them into themes",
          "exact-quote",
          "card-4",
          ["AI can group them into themes"],
          3,
        ),
        el(
          "t3",
          "process-step",
          "a short FAQ answer you write once and reuse",
          "exact-quote",
          "card-4",
          ["a short FAQ answer you write once and reuse"],
          4,
        ),
        deco("d1", "dots"),
      ],
      [
        rel(
          "r1",
          "sequence",
          "t1",
          "t2",
          "card-4",
          "customer messages shows what people ask again and again. AI can group them into themes",
        ),
        rel(
          "r2",
          "sequence",
          "t2",
          "t3",
          "card-4",
          "AI can group them into themes. Each theme becomes a short FAQ answer",
        ),
      ],
      true,
    ),
  ];
}

/** Case B: labels are faithful summaries of cited quotes. None of them can pass without a human. */
export function mockPlanCaseB(): Slide[] {
  const s = (
    id: string,
    type: PlanVisualElement["type"],
    text: string,
    sectionId: string,
    quote: string,
    order: number,
  ) => el(id, type, text, "faithful-summary", sectionId, [quote], order);
  return [
    titleSlide(),
    slide(
      2,
      "card-2",
      "Draft faster replies",
      "process-flow",
      [
        s(
          "s1",
          "process-step",
          "Start with a few bullet points",
          "card-2",
          "turn a few bullet points",
          1,
        ),
        s(
          "s2",
          "process-step",
          "Get a friendly email",
          "card-2",
          "into a clear, friendly email",
          2,
        ),
        s("s3", "process-step", "It takes seconds", "card-2", "in seconds", 3),
        s(
          "co",
          "callout",
          "Reuse good drafts as templates",
          "card-2",
          "Teams often reuse the best drafts as templates.",
          4,
        ),
        deco("d1", "document+arrow"),
      ],
      [
        rel("r1", "sequence", "s1", "s2", "card-2", "bullet points into a clear, friendly email"),
        rel("r2", "sequence", "s2", "s3", "card-2", "friendly email in seconds"),
      ],
      true,
    ),
    slide(
      3,
      "card-3",
      "Keep your tone consistent",
      "cards-and-steps",
      [
        s(
          "p1",
          "process-step",
          "Show the AI a few examples",
          "card-3",
          "Give the AI two or three examples of your best replies",
          1,
        ),
        s(
          "p2",
          "process-step",
          "Ask it to match your voice",
          "card-3",
          "ask it to match that voice",
          2,
        ),
        s(
          "c1",
          "card",
          "Customers notice inconsistent messages",
          "card-3",
          "Customers notice when messages sound different from person to person.",
          3,
        ),
        s(
          "c2",
          "card",
          "Messages stay on brand",
          "card-3",
          "This keeps every message on brand.",
          4,
        ),
        deco("d1", "circle"),
      ],
      [
        rel("r1", "juxtaposition", "c1", "c2"),
        rel(
          "r2",
          "sequence",
          "p1",
          "p2",
          "card-3",
          "examples of your best replies and ask it to match that voice",
        ),
      ],
      true,
    ),
    slide(
      4,
      "card-4",
      "Spot common questions",
      "process-flow",
      [
        s(
          "co",
          "callout",
          "Shows the questions people ask repeatedly",
          "card-4",
          "shows what people ask again and again",
          1,
        ),
        s(
          "t1",
          "process-step",
          "Review a month of customer messages",
          "card-4",
          "Reading a month of customer messages",
          2,
        ),
        s(
          "t2",
          "process-step",
          "Group them into themes",
          "card-4",
          "AI can group them into themes",
          3,
        ),
        s(
          "t3",
          "process-step",
          "Write a short FAQ answer once",
          "card-4",
          "a short FAQ answer you write once and reuse",
          4,
        ),
        deco("d1", "dots"),
      ],
      [
        rel(
          "r1",
          "sequence",
          "t1",
          "t2",
          "card-4",
          "customer messages shows what people ask again and again. AI can group them into themes",
        ),
        rel(
          "r2",
          "sequence",
          "t2",
          "t3",
          "card-4",
          "AI can group them into themes. Each theme becomes a short FAQ answer",
        ),
      ],
      true,
    ),
  ];
}

export interface MockInvalidCase {
  id: string;
  description: string;
  slides: unknown[];
  /** Overall state the validator must report. */
  expectedState: "FAIL" | "NEEDS_HUMAN_REVIEW";
  /** A `check` name that must appear among the validator items. */
  expectedCheck: string;
}

function planOf(s: Slide | undefined): SlidePlan {
  if (!s?.plan) throw new Error("mock planner fixture is missing a plan");
  return s.plan;
}
function elOf(plan: SlidePlan, id: string): PlanVisualElement {
  const e = plan.elements.find((x) => x.id === id);
  if (!e) throw new Error(`mock planner fixture is missing element ${id}`);
  return e;
}

/** Case C: invalid or risky plans, each derived from Case A/B by one deliberate mutation. */
export function mockPlanCaseC(): MockInvalidCase[] {
  const mk = (
    id: string,
    description: string,
    expectedState: MockInvalidCase["expectedState"],
    expectedCheck: string,
    mutate: (slides: Slide[]) => unknown[] | void,
    base: () => Slide[] = mockPlanCaseA,
  ): MockInvalidCase => {
    const slides = base();
    const out = mutate(slides);
    return { id, description, slides: out ?? slides, expectedState, expectedCheck };
  };
  const p = (slides: Slide[], n: number) => planOf(slides[n - 1]);
  return [
    mk(
      "C1-unsupported-number",
      "summary introduces a number absent from the script",
      "FAIL",
      "summary-defect",
      (s) => {
        const e = elOf(p(s, 2), "co");
        e.provenance = "faithful-summary";
        e.text = "Cuts drafting time by 80%";
      },
    ),
    mk(
      "C2-invalid-quote",
      "exact quote does not occur in the section",
      "FAIL",
      "source-missing",
      (s) => {
        const e = elOf(p(s, 2), "s1");
        e.text = "some bullet points";
        e.sources = [src("card-2", "some bullet points")];
      },
    ),
    mk(
      "C3-missing-section",
      "source points at a section that does not exist",
      "FAIL",
      "source-bad-section",
      (s) => {
        elOf(p(s, 2), "s1").sources = [src("card-9", "a few bullet points")];
      },
    ),
    mk(
      "C4-ambiguous-quote",
      "quote occurs more than once in its section; the validator must not choose",
      "FAIL",
      "source-ambiguous",
      (s) => {
        const e = elOf(p(s, 3), "c2");
        e.text = "message";
        e.sources = [src("card-3", "message")];
      },
    ),
    mk(
      "C5-missing-source",
      "an exact-quote element carries no source",
      "FAIL",
      "missing-source",
      (s) => {
        delete elOf(p(s, 2), "s1").sources;
      },
    ),
    mk(
      "C6-unsupported-causal-relation",
      "a causal arrow with no script basis",
      "FAIL",
      "relation-cause",
      (s) => {
        p(s, 2).relations?.push(rel("r3", "cause", "s1", "s3"));
      },
    ),
    mk(
      "C7-causal-relation-with-support",
      "a causal arrow with a quote naming both ends is still high-risk review",
      "NEEDS_HUMAN_REVIEW",
      "relation-cause",
      (s) => {
        p(s, 2).relations?.push(
          rel(
            "r3",
            "cause",
            "s1",
            "s3",
            "card-2",
            "bullet points into a clear, friendly email in seconds",
          ),
        );
      },
    ),
    mk(
      "C8-sequence-against-script-order",
      "sequence arrow runs against the order of the script",
      "FAIL",
      "sequence-order",
      (s) => {
        const r = p(s, 2).relations?.[0];
        if (r) {
          r.from = "s2";
          r.to = "s1";
        }
      },
    ),
    mk(
      "C9-provider-generated-addition",
      "text invented by a provider",
      "FAIL",
      "provider-addition",
      (s) => {
        p(s, 2).elements.push({
          id: "pg",
          type: "callout",
          text: "AI saves hours every week",
          provenance: "provider-generated-addition",
        });
      },
    ),
    mk(
      "C10-decorative-with-instructional-text",
      "decorative element that carries text",
      "FAIL",
      "decorative-has-text",
      (s) => {
        const e = elOf(p(s, 2), "d1");
        (e as { text?: string | null }).text = "Click here to learn more";
      },
    ),
    mk(
      "C11-user-addition-without-approval",
      "user-approved-addition with no application approval record",
      "FAIL",
      "user-addition-unapproved",
      (s) => {
        p(s, 2).elements.push({
          id: "ua",
          type: "callout",
          text: "Always proofread before sending.",
          provenance: "user-approved-addition",
        });
      },
    ),
    mk(
      "C12-repeated-source",
      "two exact quotes on one slide cite overlapping script text",
      "FAIL",
      "repeated-source",
      (s) => {
        p(s, 2).elements.push(
          el(
            "dup",
            "paragraph",
            "few bullet points into a clear",
            "exact-quote",
            "card-2",
            ["few bullet points into a clear"],
            6,
          ),
        );
      },
    ),
    mk(
      "C13-missing-narration",
      "a slide that should narrate its section has no narration, leaving a gap",
      "FAIL",
      "narration-gap",
      (s) => {
        delete p(s, 3).narration;
      },
    ),
    mk(
      "C14-duplicate-narration",
      "two slides narrate the same text without declared reuse",
      "FAIL",
      "narration-duplicate",
      (s) => {
        p(s, 4).narration?.push({ sectionId: "card-3", mode: "section-body" });
      },
    ),
    mk(
      "C15-wrong-script-version",
      "plan targets another script version",
      "FAIL",
      "script-version",
      (s) => {
        p(s, 2).scriptVersionId = "script-v0";
      },
    ),
    mk(
      "C16-planner-supplied-offsets",
      "planner tries to supply offsets; the strict schema rejects them",
      "FAIL",
      "plan-schema",
      (s) => {
        const first = elOf(p(s, 2), "s1").sources?.[0];
        if (first) (first as unknown as Record<string, unknown>).startOffset = 3;
      },
    ),
    mk(
      "C17-forged-validation-result",
      "planner forges a validation result inside the plan",
      "FAIL",
      "plan-schema",
      (s) => {
        (p(s, 2) as unknown as Record<string, unknown>).validation = { state: "PASS" };
      },
    ),
    mk(
      "C18-unrelated-summary",
      "summary shares no content word with its quote",
      "FAIL",
      "summary-defect",
      (s) => {
        elOf(p(s, 2), "s1").text = "Quarterly revenue targets";
      },
      mockPlanCaseB,
    ),
    mk(
      "C19-strengthened-summary",
      "summary adds absolute wording; high-risk review, never auto-pass",
      "NEEDS_HUMAN_REVIEW",
      "faithful-summary",
      (s) => {
        elOf(p(s, 3), "c2").text = "Messages always stay on brand, guaranteed";
      },
      mockPlanCaseB,
    ),
  ];
}
