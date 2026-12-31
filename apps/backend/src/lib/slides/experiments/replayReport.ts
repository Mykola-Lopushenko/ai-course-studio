import type { VerifiedReplayInputs } from "./savedResponseVerification";

/**
 * Pre-15C Milestone P3B-2B.6 (OFFLINE, PURE). Formats the evaluation report for a replayed saved response. It only
 * restates what the replay verified and what the existing renderer's manifest and diagnostics reported; it decides
 * nothing and approves nothing. Visual quality is never claimed here: nobody has opened the file.
 */
interface ManifestLike {
  slides?: {
    slideId: string;
    order: number;
    layoutIntent: string;
    layout: string;
    elements: { elementId: string; role: string; type: string; text: string }[];
    decorative?: unknown[];
    relations?: unknown[];
    notes?: unknown;
  }[];
  reviewItemIds?: string[];
}
interface DiagLike {
  severity: string;
  code: string;
  slideId: string | null;
  elementId: string | null;
  message: string;
}

export interface EvaluationReportData {
  experimentId: string;
  verification: VerifiedReplayInputs;
  reviewPacketMatchesRebuilt: boolean;
  manifest: ManifestLike | null;
  diagnostics: DiagLike[];
  renderStatus: string | null;
  validationState: string | null;
  readiness: string | null;
  openReviewItems: number | null;
  pptxFile: string | null;
}

const words = (s: string): number => (s.trim() === "" ? 0 : s.trim().split(/\s+/).length);

export function buildEvaluationReport(d: EvaluationReportData) {
  const slides = (d.manifest?.slides ?? []).map((s) => {
    const wc = s.elements.reduce((n, e) => n + words(e.text), 0);
    const own = d.diagnostics.filter((x) => x.slideId === s.slideId);
    return {
      slideId: s.slideId,
      order: s.order,
      layoutIntent: s.layoutIntent,
      layout: s.layout,
      elementCount: s.elements.length,
      visibleWords: wc,
      overflowDiagnostics: own.filter((x) => /overflow|out-of-bounds/.test(x.code)).length,
      unsupportedDiagnostics: own.filter((x) => /unsupported/.test(x.code)).length,
      hasSpeakerNotes: Boolean(s.notes),
    };
  });
  return {
    reportVersion: "p3b2b6-evaluation-report-1",
    experimentId: d.experimentId,
    status: "EVALUATION ONLY - NOT APPROVED",
    humanApprovalEstablished: false,
    strictRenderAllowed: false,
    productionPublishingAllowed: false,
    provenance: d.verification.provenance,
    limitations: d.verification.limitations,
    reviewPacketMatchesRebuilt: d.reviewPacketMatchesRebuilt,
    validationState: d.validationState,
    readiness: d.readiness,
    openReviewItems: d.openReviewItems,
    renderStatus: d.renderStatus,
    pptxFile: d.pptxFile,
    slideCount: slides.length,
    totalVisibleWords: slides.reduce((n, s) => n + s.visibleWords, 0),
    slides,
    diagnosticCounts: {
      blocking: d.diagnostics.filter((x) => x.severity === "blocking").length,
      warning: d.diagnostics.filter((x) => x.severity === "warning").length,
    },
    diagnostics: d.diagnostics,
    visualQualityVerified: false,
    visualQualityNote:
      "Not verified: the file has not been opened or rasterised. Open it in PowerPoint to judge density and layout.",
  };
}

export type EvaluationReport = ReturnType<typeof buildEvaluationReport>;

export function renderEvaluationReportMarkdown(r: EvaluationReport): string {
  const rows = r.slides
    .map(
      (s) =>
        `| ${s.order} | ${s.slideId} | ${s.layoutIntent} | ${s.layout} | ${s.elementCount} | ${s.visibleWords} | ${s.overflowDiagnostics} | ${s.unsupportedDiagnostics} |`,
    )
    .join("\n");
  const diag = r.diagnostics.length
    ? r.diagnostics
        .map(
          (x) =>
            `- [${x.severity}] ${x.code} ${x.slideId ?? ""} ${x.elementId ?? ""}: ${x.message}`,
        )
        .join("\n")
    : "- none";
  return `# Evaluation report - ${r.experimentId}

**EVALUATION ONLY - NOT AN APPROVED DECK.** Human approval is NOT established, strict rendering stays blocked, and this output must not be published.

## Provenance
- Status: ${r.provenance.status} (cryptographic binding: ${String(r.provenance.cryptographicBinding)})
- Explicit local trust given by operator: ${String(r.provenance.explicitLocalTrustGiven)}
- ${r.provenance.note}
${r.limitations.map((l) => `- Limitation: ${l}`).join("\n")}

## Replay
- Rebuilt review packet equals the saved one: ${String(r.reviewPacketMatchesRebuilt)}
- P1 validation state: ${r.validationState ?? "n/a"}
- Readiness: ${r.readiness ?? "n/a"}; open review items: ${r.openReviewItems ?? "n/a"}
- Render status: ${r.renderStatus ?? "not rendered"}; file: ${r.pptxFile ?? "none"}

## Slides (${r.slideCount}, ${r.totalVisibleWords} visible words in total)
| # | slide | intent | layout | elements | words | overflow diag. | unsupported diag. |
|---|---|---|---|---|---|---|---|
${rows}

## Renderer diagnostics (${r.diagnosticCounts.blocking} blocking, ${r.diagnosticCounts.warning} warning)
${diag}

## Not verified
${r.visualQualityNote}
`;
}
