import type { PlanVisualElement, Slide, SlidePlan } from "@ai-course-builder/shared";
import { mockApprovedScript, mockPlanCaseA, mockPlanCaseB } from "../mockSlidePlanner";
import type { ApprovedScriptInput } from "../sourceSpanResolver";

/**
 * Pre-15C P2. MOCK-ONLY evaluation fixtures for the experimental renderer. Synthetic, hand-written, deterministic;
 * no AI call. Every visible string is a verbatim (exact-quote) substring of the fixture's approved script, so the
 * fixtures exercise layout, not summarisation. Scripts are NOT edited to make layouts easier: if a layout fails, that
 * is recorded by the renderer's diagnostics.
 */
export interface EvaluationFixture {
  id: string;
  title: string;
  description: string;
  script: ApprovedScriptInput;
  slides: Slide[];
}

type Rel = NonNullable<SlidePlan["relations"]>[number];
const VERSION = "eval-script-v1";

const ex = (
  script: ApprovedScriptInput,
  sectionId: string,
  id: string,
  type: PlanVisualElement["type"],
  text: string,
  readingOrder?: number,
): PlanVisualElement => {
  const section = script.sections.find((s) => s.id === sectionId);
  // Fixture construction guard: every exact quote must really occur in its section (heading + body).
  if (!section || !`${section.heading}\n${section.content}`.includes(text))
    throw new Error(`fixture error: "${text}" is not in section ${sectionId}`);
  return {
    id,
    type,
    text,
    provenance: "exact-quote",
    sources: [{ sectionId, quote: text }],
    ...(readingOrder !== undefined ? { readingOrder } : {}),
  };
};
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
  ...(sectionId && support ? { support: [{ sectionId, quote: support }] } : {}),
});

function slideFor(
  script: ApprovedScriptInput,
  order: number,
  sectionId: string,
  layoutIntent: string,
  elements: PlanVisualElement[],
  relations: Rel[] = [],
): Slide {
  const section = script.sections.find((s) => s.id === sectionId)!;
  const plan: SlidePlan = {
    planVersion: "2.0",
    scriptVersionId: script.scriptVersionId,
    layoutIntent,
    title: {
      text: section.heading,
      provenance: "exact-quote",
      sources: [{ sectionId, quote: section.heading }],
    },
    elements,
    ...(relations.length ? { relations } : {}),
    ...(section.content ? { narration: [{ sectionId, mode: "section-body" as const }] } : {}),
    speakerNotes: { mode: "approved-script-excerpt" },
  };
  return {
    id: `slide-${order}`,
    order,
    title: section.heading,
    mapping: { scriptVersionId: script.scriptVersionId, scriptSectionId: sectionId },
    plan,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Fixture A: the Plan C four-card example (reuses the P1 mock planner output unchanged).
// ---------------------------------------------------------------------------------------------------------------
export const fixtureA = (): EvaluationFixture => ({
  id: "A-plan-c",
  title: "Plan C: AI for customer communication (exact quotes)",
  description:
    "The four-card example from the feasibility spike, as produced by the P1 mock planner (Case A, exact quotes).",
  script: mockApprovedScript(),
  slides: mockPlanCaseA(),
});
export const fixtureASummaries = (): EvaluationFixture => ({
  id: "A2-plan-c-summaries",
  title: "Plan C with faithful summaries (review pending)",
  description:
    "Same example using P1 mock Case B (12 faithful summaries) to show how reviewed labels look.",
  script: mockApprovedScript(),
  slides: mockPlanCaseB(),
});

// ---------------------------------------------------------------------------------------------------------------
// Fixture B: content density (short / medium / long text, dense cards, long headings).
// ---------------------------------------------------------------------------------------------------------------
export function fixtureB(): EvaluationFixture {
  const script: ApprovedScriptInput = {
    scriptVersionId: VERSION,
    sections: [
      {
        id: "b1",
        heading:
          "How small teams can use clear, consistent customer communication to build lasting trust over time",
        content: "Trust grows when replies are clear.",
      },
      {
        id: "b2",
        heading: "Writing a helpful reply",
        content:
          "Start with the customer's question. Answer it in the first sentence. Add one useful next step, and keep the tone friendly and calm.",
      },
      {
        id: "b3",
        heading: "Why examples matter",
        content:
          "When you show the assistant two or three real replies that your team is proud of, it learns the vocabulary, the length, the level of warmth and the way you usually close a message, so new drafts sound like they came from your own team rather than from a stranger who has never read a single customer email.",
      },
      {
        id: "b4",
        heading: "Three habits of reliable support teams",
        content:
          "Reliable teams read every message completely before they write anything back, so the answer fits the question that was actually asked. They keep a shared folder of approved replies, so any teammate can respond in the same voice and with the same facts. They review the most common questions every month, so repeated problems turn into clearer help pages.",
      },
      {
        id: "b5",
        heading: "A five step escalation path",
        content:
          "Acknowledge the problem and thank the customer. Gather the details that the specialist will need. Hand the case to the right specialist. Confirm the handover with the customer. Follow up until the problem is closed.",
      },
      {
        id: "b6",
        heading: "Six reminders",
        content: "Be clear. Be kind. Be quick. Be honest. Be specific. Be consistent.",
      },
    ],
  };
  const slides = [
    slideFor(script, 1, "b1", "key-concept", [
      ex(script, "b1", "p1", "paragraph", "Trust grows when replies are clear.", 1),
    ]),
    slideFor(script, 2, "b2", "key-concept", [
      ex(script, "b2", "kp", "key-phrase", "Answer it in the first sentence.", 1),
      ex(script, "b2", "p1", "paragraph", "Start with the customer's question.", 2),
      ex(
        script,
        "b2",
        "p2",
        "paragraph",
        "Add one useful next step, and keep the tone friendly and calm.",
        3,
      ),
    ]),
    slideFor(script, 3, "b3", "key-concept", [
      ex(script, "b3", "p1", "paragraph", script.sections[2]!.content, 1),
    ]),
    slideFor(script, 4, "b4", "three-card-overview", [
      ex(
        script,
        "b4",
        "c1",
        "card",
        "Reliable teams read every message completely before they write anything back, so the answer fits the question that was actually asked.",
        1,
      ),
      ex(
        script,
        "b4",
        "c2",
        "card",
        "They keep a shared folder of approved replies, so any teammate can respond in the same voice and with the same facts.",
        2,
      ),
      ex(
        script,
        "b4",
        "c3",
        "card",
        "They review the most common questions every month, so repeated problems turn into clearer help pages.",
        3,
      ),
    ]),
    slideFor(
      script,
      5,
      "b5",
      "process-sequence",
      [
        ex(
          script,
          "b5",
          "s1",
          "process-step",
          "Acknowledge the problem and thank the customer.",
          1,
        ),
        ex(
          script,
          "b5",
          "s2",
          "process-step",
          "Gather the details that the specialist will need.",
          2,
        ),
        ex(script, "b5", "s3", "process-step", "Hand the case to the right specialist.", 3),
        ex(script, "b5", "s4", "process-step", "Confirm the handover with the customer.", 4),
        ex(script, "b5", "s5", "process-step", "Follow up until the problem is closed.", 5),
      ],
      [
        rel("r1", "sequence", "s1", "s2"),
        rel("r2", "sequence", "s2", "s3"),
        rel("r3", "sequence", "s3", "s4"),
        rel("r4", "sequence", "s4", "s5"),
      ],
    ),
    slideFor(
      script,
      6,
      "b6",
      "summary-takeaways",
      ["Be clear.", "Be kind.", "Be quick.", "Be honest.", "Be specific.", "Be consistent."].map(
        (t, i) => ex(script, "b6", `r${i + 1}`, "paragraph", t, i + 1),
      ),
    ),
  ];
  return {
    id: "B-density",
    title: "Content density",
    description:
      "Short, medium and long text; a long heading; dense cards; five long step labels; six rows.",
    script,
    slides,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Fixture C: relationship variety (sequence, contrast, grouping, comparison). No unsupported causality.
// ---------------------------------------------------------------------------------------------------------------
export function fixtureC(): EvaluationFixture {
  const script: ApprovedScriptInput = {
    scriptVersionId: VERSION,
    sections: [
      {
        id: "c1",
        heading: "From question to answer",
        content:
          "Read the customer question. Find the matching help article. Reply with a link and a short note.",
      },
      {
        id: "c2",
        heading: "Two ways to answer",
        content:
          "Live chat answers in minutes but needs a person online. Email can wait a day but works around the clock.",
      },
      {
        id: "c3",
        heading: "What a good reply includes",
        content:
          "A greeting sets a friendly tone. The answer comes first. A next step closes the message.",
      },
      {
        id: "c4",
        heading: "Side by side",
        content: "Short replies are quick to read. Long replies can carry more detail.",
      },
    ],
  };
  const slides = [
    slideFor(
      script,
      1,
      "c1",
      "process-sequence",
      [
        ex(script, "c1", "s1", "process-step", "Read the customer question", 1),
        ex(script, "c1", "s2", "process-step", "Find the matching help article", 2),
        ex(script, "c1", "s3", "process-step", "Reply with a link and a short note", 3),
        deco("d1", "circle"),
      ],
      [
        rel(
          "r1",
          "sequence",
          "s1",
          "s2",
          "c1",
          "Read the customer question. Find the matching help article",
        ),
        rel(
          "r2",
          "sequence",
          "s2",
          "s3",
          "c1",
          "Find the matching help article. Reply with a link and a short note",
        ),
      ],
    ),
    slideFor(
      script,
      2,
      "c2",
      "two-column-comparison",
      [
        ex(script, "c2", "a", "card", "Live chat answers in minutes but needs a person online.", 1),
        ex(script, "c2", "b", "card", "Email can wait a day but works around the clock.", 2),
      ],
      [
        rel(
          "r1",
          "contrast",
          "a",
          "b",
          "c2",
          "Live chat answers in minutes but needs a person online. Email can wait a day",
        ),
      ],
    ),
    slideFor(
      script,
      3,
      "c3",
      "summary-takeaways",
      [
        ex(script, "c3", "g1", "paragraph", "A greeting sets a friendly tone.", 1),
        ex(script, "c3", "g2", "paragraph", "The answer comes first.", 2),
        ex(script, "c3", "g3", "paragraph", "A next step closes the message.", 3),
      ],
      [rel("r1", "grouping", "g1", "g2"), rel("r2", "grouping", "g2", "g3")],
    ),
    slideFor(
      script,
      4,
      "c4",
      "two-column-comparison",
      [
        ex(script, "c4", "a", "card", "Short replies are quick to read.", 1),
        ex(script, "c4", "b", "card", "Long replies can carry more detail.", 2),
      ],
      [rel("r1", "juxtaposition", "a", "b")],
    ),
  ];
  return {
    id: "C-relationships",
    title: "Relationship variety",
    description:
      "Sequence (arrows), contrast and comparison (divider), grouping (container). Every glyph is backed by a declared relation.",
    script,
    slides,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Fixture D: the six required layout intents on synthetic content.
// ---------------------------------------------------------------------------------------------------------------
export function fixtureD(): EvaluationFixture {
  const script: ApprovedScriptInput = {
    scriptVersionId: VERSION,
    sections: [
      { id: "d1", heading: "Understanding Customer Feedback", content: "" },
      {
        id: "d2",
        heading: "Why feedback matters",
        content:
          "Feedback shows what customers value. Listening early prevents small problems from growing. Teams that listen can improve with confidence.",
      },
      {
        id: "d3",
        heading: "Two approaches",
        content:
          "Surveys collect structured answers from many people. Interviews gather detailed stories from a few people.",
      },
      {
        id: "d4",
        heading: "Three channels",
        content:
          "Email reaches customers where they already read. Chat captures reactions in the moment. Phone calls build personal trust.",
      },
      {
        id: "d5",
        heading: "A simple routine",
        content:
          "Collect responses every week. Group them into themes. Share the themes with the team. Choose one change to test.",
      },
      {
        id: "d6",
        heading: "Key takeaways",
        content: "Listen early. Look for themes. Test one change at a time.",
      },
    ],
  };
  const slides = [
    slideFor(script, 1, "d1", "title-intro", [
      ex(script, "d2", "a1", "agenda-chip", "Why feedback matters", 1),
      ex(script, "d3", "a2", "agenda-chip", "Two approaches", 2),
      ex(script, "d4", "a3", "agenda-chip", "Three channels", 3),
      ex(script, "d5", "a4", "agenda-chip", "A simple routine", 4),
      ex(script, "d6", "a5", "agenda-chip", "Key takeaways", 5),
      deco("x1", "circle"),
    ]),
    slideFor(script, 2, "d2", "key-concept", [
      ex(
        script,
        "d2",
        "kp",
        "key-phrase",
        "Listening early prevents small problems from growing.",
        1,
      ),
      ex(script, "d2", "p1", "paragraph", "Feedback shows what customers value.", 2),
      ex(script, "d2", "p2", "paragraph", "Teams that listen can improve with confidence.", 3),
    ]),
    slideFor(
      script,
      3,
      "d3",
      "two-column-comparison",
      [
        ex(script, "d3", "a", "card", "Surveys collect structured answers from many people.", 1),
        ex(script, "d3", "b", "card", "Interviews gather detailed stories from a few people.", 2),
      ],
      [rel("r1", "juxtaposition", "a", "b")],
    ),
    slideFor(script, 4, "d4", "three-card-overview", [
      ex(script, "d4", "c1", "card", "Email reaches customers where they already read.", 1),
      ex(script, "d4", "c2", "card", "Chat captures reactions in the moment.", 2),
      ex(script, "d4", "c3", "card", "Phone calls build personal trust.", 3),
    ]),
    slideFor(
      script,
      5,
      "d5",
      "process-sequence",
      [
        ex(script, "d5", "s1", "process-step", "Collect responses every week", 1),
        ex(script, "d5", "s2", "process-step", "Group them into themes", 2),
        ex(script, "d5", "s3", "process-step", "Share the themes with the team", 3),
        ex(script, "d5", "s4", "process-step", "Choose one change to test", 4),
      ],
      [
        rel(
          "r1",
          "sequence",
          "s1",
          "s2",
          "d5",
          "Collect responses every week. Group them into themes",
        ),
        rel(
          "r2",
          "sequence",
          "s2",
          "s3",
          "d5",
          "Group them into themes. Share the themes with the team",
        ),
        rel(
          "r3",
          "sequence",
          "s3",
          "s4",
          "d5",
          "Share the themes with the team. Choose one change to test",
        ),
      ],
    ),
    slideFor(script, 6, "d6", "summary-takeaways", [
      ex(script, "d6", "t1", "paragraph", "Listen early.", 1),
      ex(script, "d6", "t2", "paragraph", "Look for themes.", 2),
      ex(script, "d6", "t3", "paragraph", "Test one change at a time.", 3),
    ]),
  ];
  return {
    id: "D-layout-variety",
    title: "Layout variety",
    description:
      "title-intro, key-concept, two-column-comparison, three-card-overview, process-sequence, summary-takeaways.",
    script,
    slides,
  };
}

export const allEvaluationFixtures = (): EvaluationFixture[] => [
  fixtureA(),
  fixtureASummaries(),
  fixtureB(),
  fixtureC(),
  fixtureD(),
];
