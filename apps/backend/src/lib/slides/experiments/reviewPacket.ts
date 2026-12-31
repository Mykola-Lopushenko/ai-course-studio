import type { PlanReviewItem, Slide } from "@ai-course-builder/shared";
import { groupLowRiskReviewItemsBySlide, sha256Hex, type ReviewGroup } from "../reviewItems";
import type { PlanValidationResult } from "../slidePlanValidator";
import type { SourceMapEntry } from "../planner/slidePlanAssembler";
import type { SlidePlanDraft } from "../planner/slidePlanDraftSchema";
import type { SentenceIndex } from "../planner/sentenceIndexer";
import { DECISIONS_FORMAT } from "./reviewDecisionLoader";

/**
 * Pre-15C Milestone P3A (OFFLINE). A human-readable review packet. It is a DISPLAY of what a reviewer would have to
 * decide. It is NOT evidence that anyone reviewed anything, and it contains no decision. The `decisionTemplate` is
 * invalid by construction (placeholder decision, blank reviewer) so it can never be approved by accident.
 */
export const PACKET_VERSION = "p3a-review-packet-1";

export function experimentIdFor(parts: {
  fixtureFingerprint: string;
  scenario: string;
  promptFingerprint: string;
}): string {
  return `exp-${sha256Hex(`${parts.fixtureFingerprint}|${parts.scenario}|${parts.promptFingerprint}`).slice(0, 16)}`;
}

export interface ReviewPacket {
  packetVersion: string;
  experimentId: string;
  notEvidenceOfReview: true;
  offlineSimulationOnly: true;
  scriptVersionId: string;
  scriptFingerprint: string;
  fixtureStatus: string;
  validationState: PlanValidationResult["state"];
  slides: PacketSlide[];
  reviewItems: PacketReviewItem[];
  /** Presentation-only grouping of low-risk items. Every item still needs its own decision. */
  reviewGroups: ReviewGroup[];
  decisionTemplate: {
    format: string;
    offlineSimulationOnly: true;
    note: string;
    decisions: Record<string, string>[];
  };
}

interface PacketSource {
  sentenceIds: string[];
  exactExcerpts: string[];
}
export interface PacketSlide {
  slideId: string;
  order: number;
  layoutIntent: string;
  title: { visibleText: string; provenance: string } & PacketSource;
  elements: ({
    elementId: string;
    type: string;
    provenance: string;
    visibleText: string | null;
  } & PacketSource)[];
  relations: {
    relationId: string;
    type: string;
    from: string;
    to: string;
    evidenceSentenceIds: string[];
    evidenceExcerpts: string[];
  }[];
  validationItemCount: number;
}
export interface PacketReviewItem {
  reviewItemId: string;
  fingerprint: string;
  slideId: string;
  category: string;
  severity: string;
  elementIds: string[];
  relationIds: string[];
  visibleContent: string;
  sourceQuotes: PlanReviewItem["sourceQuotes"];
  reason: string;
  suggestedAction: string;
  signals: string[];
}

export function buildReviewPacket(input: {
  experimentId: string;
  fixtureStatus: string;
  index: SentenceIndex;
  draft: SlidePlanDraft;
  slides: readonly Slide[];
  sourceMap: readonly SourceMapEntry[];
  validation: PlanValidationResult;
}): ReviewPacket {
  const text = new Map(input.index.sentences.map((s) => [s.id, s.text]));
  const excerpts = (ids: readonly string[]) => ids.map((id) => text.get(id) ?? "<missing>");
  const sources = (slideId: string, elementId: string): PacketSource => {
    const ids =
      input.sourceMap.find((m) => m.slideId === slideId && m.elementId === elementId)
        ?.sentenceIds ?? [];
    return { sentenceIds: [...ids], exactExcerpts: excerpts(ids) };
  };
  const slides: PacketSlide[] = input.slides.map((s, i) => {
    const plan = s.plan!;
    const draftRels = input.draft.slides[i]?.relations ?? [];
    return {
      slideId: s.id,
      order: s.order,
      layoutIntent: plan.layoutIntent,
      title: {
        visibleText: plan.title.text,
        provenance: plan.title.provenance,
        ...sources(s.id, "title"),
      },
      elements: plan.elements.map((e) => ({
        elementId: e.id,
        type: e.type,
        provenance: e.provenance,
        visibleText: "text" in e && typeof e.text === "string" ? e.text : null,
        ...sources(s.id, e.id),
      })),
      relations: (plan.relations ?? []).map((r) => {
        const ev = draftRels.find((d) => d.id === r.id)?.evidenceSentenceIds ?? [];
        return {
          relationId: r.id,
          type: r.type,
          from: r.from,
          to: r.to,
          evidenceSentenceIds: [...ev],
          evidenceExcerpts: excerpts(ev),
        };
      }),
      validationItemCount: input.validation.items.filter((v) => v.slideId === s.id).length,
    };
  });
  const items: PacketReviewItem[] = input.validation.reviewItems.map((r) => ({
    reviewItemId: r.id,
    fingerprint: r.fingerprint,
    slideId: r.slideId,
    category: r.category,
    severity: r.severity,
    elementIds: r.elementIds,
    relationIds: r.relationIds,
    visibleContent: r.visibleContent,
    sourceQuotes: r.sourceQuotes,
    reason: r.reason,
    suggestedAction: r.suggestedAction,
    signals: r.signals,
  }));
  return {
    packetVersion: PACKET_VERSION,
    experimentId: input.experimentId,
    notEvidenceOfReview: true,
    offlineSimulationOnly: true,
    scriptVersionId: input.index.scriptVersionId,
    scriptFingerprint: input.index.scriptFingerprint,
    fixtureStatus: input.fixtureStatus,
    validationState: input.validation.state,
    slides,
    reviewItems: items,
    reviewGroups: groupLowRiskReviewItemsBySlide(input.validation.reviewItems),
    decisionTemplate: {
      format: DECISIONS_FORMAT,
      offlineSimulationOnly: true,
      note: "Template only. Replace PLACEHOLDER values deliberately; a reviewerId in a local file is not an authenticated identity and an offline decision is not production authorization.",
      decisions: items.map((r) => ({
        reviewItemId: r.reviewItemId,
        fingerprint: r.fingerprint,
        decision: "PLACEHOLDER_approved_or_rejected",
        reviewerId: "",
        decidedAt: "",
        scriptVersionId: input.index.scriptVersionId,
      })),
    },
  };
}
