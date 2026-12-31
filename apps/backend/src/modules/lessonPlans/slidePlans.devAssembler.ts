import type { PlanVisualElement, Slide, SlidePlan } from "@ai-course-builder/shared";
import { HttpError } from "../../middleware/errorHandler";

/**
 * P3B-2B.10C-A3c. DETERMINISTIC DEVELOPMENT-ONLY ASSEMBLER (sourceType MOCK). Builds a Slide Plan v2 deck from the
 * lesson's ACTUAL approved script so the review/approval workflow can be exercised in a browser. It is not a planner:
 * it summarises nothing and writes no educational content.
 *
 *  - Every visible string is an EXACT, copied substring of one script section (a heading, or a sentence of the
 *    section body). Nothing is paraphrased, shortened, reordered, translated or invented, so there are no fabricated
 *    quotes, claims or citations. A candidate quote is used only if it occurs exactly once in its section text
 *    (`heading\n content`, the resolver's address space) and has no surrounding whitespace; otherwise it is skipped.
 *  - Section ids are the script's own (the caller has already applied the `section-<n>` fallback); nothing is fixed.
 *  - The only structure it adds beyond copied text is one "juxtaposition" relation between a slide's first two cards;
 *    the validator turns that into a human review item (see contentSlide).
 *  - Deterministic: the same script always yields the same deck. No clock, randomness, network or provider.
 *  - It never decides validity. The caller persists the deck through the production creation service, whose validator
 *    runs for real; a deck that FAILs is recorded as BLOCKED_FAIL, never reported as success.
 *
 * Pure: imports only shared types. It touches no database, so it needs no Slide Plan engine access.
 */
export interface DevAssemblerSection {
  id: string;
  heading: string;
  content: string;
}
export interface DevAssemblerScript {
  scriptVersionId: string;
  sections: DevAssemblerSection[];
}

export class SlidePlanDevAssemblyError extends HttpError {
  constructor(
    public code: "SCRIPT_UNSUITABLE",
    message: string,
  ) {
    super(409, message);
    this.name = "SlidePlanDevAssemblyError";
  }
}

/** Provenance label stored on the plan so a dev deck can always be told apart from a generated one. */
export const DEV_ASSEMBLER_VERSION = "dev-mock-assembler-1";

const MAX_CONTENT_SLIDES = 8;
const MAX_AGENDA_CHIPS = 6;
const MAX_CARDS_PER_SLIDE = 3;
/** Stay under the validator's 60-word density limit with room for the title. */
const MAX_ELEMENT_WORDS = 40;
const MAX_SENTENCE_CHARS = 200;

const sectionText = (s: DevAssemblerSection) => `${s.heading}\n${s.content}`;

/** Overlapping occurrence count, the same rule the span resolver applies. */
function occurrences(text: string, quote: string): number {
  let n = 0;
  for (let i = text.indexOf(quote); i !== -1; i = text.indexOf(quote, i + 1)) n++;
  return n;
}

const usableQuote = (s: DevAssemblerSection, q: string) =>
  q.length > 0 && q === q.trim() && occurrences(sectionText(s), q) === 1;

const words = (t: string) => t.split(/\s+/).filter(Boolean).length;

/** Sentences are verbatim slices of the body (trimmed, which keeps them substrings). */
function sentences(content: string): string[] {
  return (content.match(/[^.!?]+[.!?]+["')\]]*|[^.!?]+$/g) ?? [])
    .map((x) => x.trim())
    .filter((x) => x.length >= 3 && x.length <= MAX_SENTENCE_CHARS);
}

const src = (sectionId: string, quote: string) => ({ sectionId, quote });

function slide(
  order: number,
  scriptVersionId: string,
  section: DevAssemblerSection,
  layoutIntent: string,
  elements: PlanVisualElement[],
  narrate: boolean,
  relations: NonNullable<SlidePlan["relations"]> = [],
  titleText: string = section.heading,
): Slide {
  const plan: SlidePlan = {
    planVersion: "2.0",
    scriptVersionId,
    layoutIntent,
    title: {
      text: titleText,
      provenance: "exact-quote",
      sources: [src(section.id, titleText)],
    },
    elements,
    ...(relations.length ? { relations } : {}),
    ...(narrate ? { narration: [{ sectionId: section.id, mode: "section-body" as const }] } : {}),
    speakerNotes: { mode: "approved-script-excerpt" },
  };
  return {
    id: `slide-${order}`,
    order,
    title: titleText,
    mapping: { scriptVersionId, scriptSectionId: section.id },
    plan,
  };
}

/** Up to three verbatim, unique sentences of a section (never `exclude`), within the word budget. */
function cardsFor(s: DevAssemblerSection, exclude?: string): PlanVisualElement[] {
  const elements: PlanVisualElement[] = [];
  let budget = MAX_ELEMENT_WORDS;
  for (const sentence of sentences(s.content)) {
    if (elements.length >= MAX_CARDS_PER_SLIDE) break;
    const w = words(sentence);
    if (sentence === exclude || w > budget || !usableQuote(s, sentence)) continue;
    budget -= w;
    elements.push({
      id: `c${elements.length + 1}`,
      type: "card",
      text: sentence,
      provenance: "exact-quote",
      sources: [src(s.id, sentence)],
      readingOrder: elements.length + 1,
    });
  }
  return elements;
}

// With two or more cards the deck DECLARES that the first two sit side by side (a "juxtaposition"). That is a content
// claim about the slide, not something the exact-quote checks can prove, so the production validator raises it as a
// human review item. It is deliberate: it is what lets a reviewer exercise decisions against a real script. No
// causal or contrastive claim is ever made, and the validator (not this file) decides what the relation means.
const juxtapositionFor = (elements: PlanVisualElement[]): NonNullable<SlidePlan["relations"]> =>
  elements.length >= 2 ? [{ id: "r1", type: "juxtaposition", from: "c1", to: "c2" }] : [];

/**
 * The renderer's layouts are exact about content: "cards-and-steps" needs exactly two cards AND one to four
 * process-steps, which this assembler never produces (it emits only cards). Declaring it for card-only content made the
 * production render refuse every such plan (layout-content-mismatch). The intent must name a layout that really holds the
 * cards: three cards -> "three-card-overview"; two -> "two-column-comparison"; one -> "key-concept"; none (a title-only
 * slide) -> "title-intro". Elements, order, quotes and relations are unchanged.
 */
export function layoutIntentForCards(cardCount: number): string {
  if (cardCount >= 3) return "three-card-overview";
  if (cardCount === 2) return "two-column-comparison";
  if (cardCount === 1) return "key-concept";
  return "title-intro";
}

function contentSlide(order: number, script: DevAssemblerScript, s: DevAssemblerSection): Slide {
  const elements = cardsFor(s);
  return slide(
    order,
    script.scriptVersionId,
    s,
    layoutIntentForCards(elements.length),
    elements,
    s.content.trim() !== "",
    juxtapositionFor(elements),
  );
}

/**
 * A manually edited script has ONE section with an EMPTY heading (see buildApprovedScriptInput), so there is no heading
 * to quote. The slide title is instead the first sentence of the narration that is short enough and occurs exactly
 * once; the remaining unique sentences become cards. Everything is still an exact substring of the approved text.
 */
const MAX_TITLE_WORDS = 20;
function headinglessSlide(script: DevAssemblerScript, s: DevAssemblerSection): Slide {
  const title = sentences(s.content).find((x) => words(x) <= MAX_TITLE_WORDS && usableQuote(s, x));
  if (!title)
    throw new SlidePlanDevAssemblyError(
      "SCRIPT_UNSUITABLE",
      "the approved script has no heading and no short, unique sentence to use as a slide title",
    );
  const elements = cardsFor(s, title);
  return slide(
    1,
    script.scriptVersionId,
    s,
    layoutIntentForCards(elements.length),
    elements,
    true,
    juxtapositionFor(elements),
    title,
  );
}

/**
 * One title/agenda slide (when the script has two or more usable sections) followed by one content slide per
 * following section (at most 9 slides). Every section with narration must get a slide: a script that has a section
 * without a usable (non-empty, unique) heading, or more sections than fit, is refused with a domain error rather than
 * assembled into a plan whose narration coverage the validator would fail.
 */
export function assembleDevSlidePlan(script: DevAssemblerScript): Slide[] {
  const only = script.sections.length === 1 ? script.sections[0] : undefined;
  if (only && only.heading.trim() === "" && only.content.trim() !== "")
    return [headinglessSlide(script, only)];
  const usable = script.sections.filter((s) => usableQuote(s, s.heading));
  if (usable.length === 0)
    throw new SlidePlanDevAssemblyError(
      "SCRIPT_UNSUITABLE",
      "the approved script has no section with a usable heading, so no faithful slide plan can be assembled",
    );

  const unrepresented = script.sections.filter(
    (s) => !usable.includes(s) && s.content.trim() !== "",
  );
  if (unrepresented.length > 0 || usable.length > MAX_CONTENT_SLIDES + 1)
    throw new SlidePlanDevAssemblyError(
      "SCRIPT_UNSUITABLE",
      unrepresented.length > 0
        ? "a section of the approved script has no usable heading to quote, so it cannot be covered faithfully"
        : "the approved script has more sections than the development assembler can cover",
    );

  const slides: Slide[] = [];
  const rest = usable.length >= 2 ? usable.slice(1) : usable;
  if (usable.length >= 2) {
    const intro = usable[0] as DevAssemblerSection;
    const chips: PlanVisualElement[] = rest.slice(0, MAX_AGENDA_CHIPS).map((s, i) => ({
      id: `a${i + 1}`,
      type: "agenda-chip",
      text: s.heading,
      provenance: "exact-quote",
      sources: [src(s.id, s.heading)],
      readingOrder: i + 1,
    }));
    slides.push(
      slide(1, script.scriptVersionId, intro, "title-agenda", chips, intro.content.trim() !== ""),
    );
  }
  for (const s of rest.slice(0, MAX_CONTENT_SLIDES))
    slides.push(contentSlide(slides.length + 1, script, s));
  return slides;
}
