import { slideSchema, type Slide } from "@ai-course-builder/shared";
import { findSection, type ApprovedScriptInput } from "../sourceSpanResolver";
import { LAYOUT_ALIASES } from "../render/layoutEngine";
import type { SlidePlanDraft } from "./slidePlanDraftSchema";
import { createSentenceResolver, type ResolvedRun } from "./sentenceResolver";
import type { SentenceIndex } from "./sentenceIndexer";
import { blocking, hasBlocking, type PlannerDiagnostic } from "./plannerDiagnostics";

/**
 * Pre-15C Milestone P3A (OFFLINE). Deterministic conversion of an UNTRUSTED draft into the existing Slide Plan v2
 * structure inside v1-compatible slide objects (the shape the P2 renderer parses).
 *
 *  - exact-quote text is DERIVED from the canonical script (a model-supplied text field is rejected earlier).
 *  - faithful-summary text is the model's proposed text, kept exactly, with application-resolved evidence; it is never
 *    marked approved (P1 raises a review item for it).
 *  - titles carry provenance and source evidence like any other visible text.
 *  - speaker notes are never authored: the plan only says `approved-script-excerpt`; P2 slices the script.
 *  - application-owned fields are injected here: planVersion, scriptVersionId, slide id/order, mapping, speakerNotes.
 * No validation is performed here beyond the trust-boundary checks; the real P1 validator runs afterwards.
 */
export interface SourceMapEntry {
  slideId: string;
  /** "title" or an element id */
  elementId: string;
  sentenceIds: string[];
}

export type AssembleOutcome =
  | { ok: true; slides: Slide[]; sourceMap: SourceMapEntry[]; diagnostics: PlannerDiagnostic[] }
  | { ok: false; diagnostics: PlannerDiagnostic[] };

type PlanSource = { sectionId: string; quote: string };
const toSources = (runs: ResolvedRun[]): PlanSource[] =>
  runs.map((r) => ({ sectionId: r.sectionId, quote: r.text }));

export function assembleSlidePlans(input: {
  script: ApprovedScriptInput;
  index: SentenceIndex;
  draft: SlidePlanDraft;
}): AssembleOutcome {
  const { script, index, draft } = input;
  const resolver = createSentenceResolver(script, index);
  const posOf = new Map(index.sentences.map((s, i) => [s.id, i] as const));
  if (resolver.integrityDiagnostics.length)
    return { ok: false, diagnostics: [...resolver.integrityDiagnostics] };

  const diagnostics: PlannerDiagnostic[] = [];
  const slides: Slide[] = [];
  const sourceMap: SourceMapEntry[] = [];

  draft.slides.forEach((ds, si) => {
    const at = `slides[${si}]`;
    const slideId = `slide-${si + 1}`;
    if (!Object.prototype.hasOwnProperty.call(LAYOUT_ALIASES, ds.layoutIntent)) {
      diagnostics.push(
        blocking(
          "unsupported-layout",
          `${at}.layoutIntent`,
          `layout "${ds.layoutIntent}" is not supported`,
        ),
      );
      return;
    }

    // title
    const titleRes = resolver.resolve(ds.title.sentenceIds, {
      mode: ds.title.provenance === "exact-quote" ? "single-run" : "multi-run",
      path: `${at}.title.sentenceIds`,
    });
    if (!titleRes.ok) {
      diagnostics.push(...titleRes.diagnostics);
      return;
    }
    const titleText =
      ds.title.provenance === "exact-quote"
        ? (titleRes.runs[0] as ResolvedRun).text
        : (ds.title.text as string);
    const title = {
      text: titleText,
      provenance: ds.title.provenance,
      sources: toSources(titleRes.runs),
    };
    sourceMap.push({
      slideId,
      elementId: "title",
      sentenceIds: titleRes.runs.flatMap((r) => r.sentenceIds),
    });

    // elements
    const elements: unknown[] = [];
    let ok = true;
    ds.elements.forEach((e, ei) => {
      const p = `${at}.elements[${ei}]`;
      if (e.provenance === "decorative-non-text") {
        elements.push({
          id: e.id,
          type: "decorative-shape",
          provenance: "decorative-non-text",
          ...(e.shape !== undefined ? { shape: e.shape } : {}),
          ...(e.readingOrder !== undefined ? { readingOrder: e.readingOrder } : {}),
        });
        return;
      }
      const res = resolver.resolve(e.sentenceIds ?? [], {
        mode: e.provenance === "exact-quote" ? "single-run" : "multi-run",
        path: `${p}.sentenceIds`,
      });
      if (!res.ok) {
        diagnostics.push(...res.diagnostics);
        ok = false;
        return;
      }
      elements.push({
        id: e.id,
        type: e.type,
        provenance: e.provenance,
        text:
          e.provenance === "exact-quote" ? (res.runs[0] as ResolvedRun).text : (e.text as string),
        sources: toSources(res.runs),
        ...(e.readingOrder !== undefined ? { readingOrder: e.readingOrder } : {}),
      });
      sourceMap.push({
        slideId,
        elementId: e.id,
        sentenceIds: res.runs.flatMap((r) => r.sentenceIds),
      });
    });

    // relations
    const relations: unknown[] = [];
    (ds.relations ?? []).forEach((r, ri) => {
      let support: PlanSource[] | undefined;
      if (r.evidenceSentenceIds && r.evidenceSentenceIds.length > 0) {
        const res = resolver.resolve(r.evidenceSentenceIds, {
          mode: "multi-run",
          path: `${at}.relations[${ri}].evidenceSentenceIds`,
        });
        if (!res.ok) {
          diagnostics.push(...res.diagnostics);
          ok = false;
          return;
        }
        support = toSources(res.runs);
      }
      relations.push({
        id: r.id,
        type: r.type,
        from: r.from,
        to: r.to,
        ...(support ? { support } : {}),
      });
    });

    // narration
    const narration: unknown[] = [];
    let firstNarratedSection: string | null = null;
    // Narration must follow the canonical script order. Positions come from the application-built index
    // (never from the planner). A proposal that is out of order is REJECTED, never silently sorted: spoken order
    // is instructional content (e.g. the steps of a process), and P1 only checks ordering between slides.
    const narratedIds = new Set<string>();
    let lastNarratedPos = -1;
    (ds.narration ?? []).forEach((n, ni) => {
      const res = resolver.resolve(n.sentenceIds, {
        mode: "multi-run",
        path: `${at}.narration[${ni}].sentenceIds`,
      });
      if (!res.ok) {
        diagnostics.push(...res.diagnostics);
        ok = false;
        return;
      }
      // Ids already narrated earlier on this slide are left to P1's duplicate/declared-reuse policy; the order
      // check applies to the ids that are new in this entry.
      const fresh = n.sentenceIds
        .filter((id) => !narratedIds.has(id))
        .map((id) => posOf.get(id) as number);
      if (fresh.length > 0 && Math.min(...fresh) < lastNarratedPos) {
        diagnostics.push(
          blocking(
            "out-of-order-selection",
            `${at}.narration[${ni}].sentenceIds`,
            "narration must follow the canonical script order within a slide; this entry narrates text that comes before text narrated by an earlier entry",
          ),
        );
        ok = false;
        return;
      }
      if (fresh.length > 0) lastNarratedPos = Math.max(lastNarratedPos, ...fresh);
      for (const id of n.sentenceIds) narratedIds.add(id);
      for (const run of res.runs) {
        firstNarratedSection ??= run.sectionId;
        const body = resolver.contentIds(run.sectionId);
        const wholeBody =
          body.length > 0 &&
          run.sentenceIds.length === body.length &&
          run.sentenceIds.every((id, k) => id === body[k]);
        const section = findSection(script, run.sectionId);
        if (section === "missing" || section === "duplicate") {
          diagnostics.push(
            blocking("assembly-no-section", `${at}.narration[${ni}]`, "unknown section"),
          );
          ok = false;
          return;
        }
        narration.push(
          wholeBody
            ? {
                sectionId: run.sectionId,
                mode: "section-body",
                ...(n.reuse ? { reuse: true } : {}),
              }
            : {
                sectionId: run.sectionId,
                mode: "quote",
                quote: run.text,
                ...(n.reuse ? { reuse: true } : {}),
              },
        );
      }
    });
    if (!ok) return;

    const mappingSection = firstNarratedSection ?? (titleRes.runs[0] as ResolvedRun).sectionId;
    const slide = {
      id: slideId,
      order: si + 1,
      title: title.text,
      mapping: { scriptVersionId: script.scriptVersionId, scriptSectionId: mappingSection },
      plan: {
        planVersion: "2.0",
        scriptVersionId: script.scriptVersionId,
        layoutIntent: ds.layoutIntent,
        title,
        elements,
        ...(relations.length ? { relations } : {}),
        ...(narration.length ? { narration } : {}),
        speakerNotes: { mode: "approved-script-excerpt" },
      },
    };
    const parsed = slideSchema.safeParse(slide);
    if (!parsed.success) {
      diagnostics.push(
        ...parsed.error.issues
          .slice(0, 20)
          .map((i) => blocking("assembly-invalid-plan", `${at}.${i.path.join(".")}`, i.message)),
      );
      return;
    }
    slides.push(parsed.data);
  });

  if (hasBlocking(diagnostics)) return { ok: false, diagnostics };
  return { ok: true, slides, sourceMap, diagnostics };
}
