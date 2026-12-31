import type { PlanValidationState } from "@ai-course-builder/shared";
import type { PlanValidationResult, ValidateSlidePlansOptions } from "../slidePlanValidator";
import type { ApprovedScriptInput } from "../sourceSpanResolver";

/**
 * Pre-15C Milestone P2. Contracts for the ISOLATED, EXPERIMENTAL Slide Plan v2 PptxGenJS renderer.
 * Nothing in the application imports this; it does not replace Gamma or the existing PptxGenJS provider.
 */

export type RenderMode = "strict" | "evaluation";
export type DiagnosticSeverity = "blocking" | "warning" | "info";

export type DiagnosticCode =
  | "validation-fail"
  | "validation-inconclusive"
  | "approval-required"
  | "unsupported-layout"
  | "layout-content-mismatch"
  | "missing-element"
  | "missing-source"
  | "text-overflow"
  | "shape-out-of-bounds"
  | "shape-overlap"
  | "font-below-target"
  | "font-shrunk"
  | "font-fallback-risk"
  | "margin-tight"
  | "relation-not-rendered"
  | "grouping-member-unresolved"
  | "grouping-out-of-bounds"
  | "relation-no-glyph"
  | "relation-unsupported"
  | "decorative-suppressed"
  | "decorative-unknown"
  | "notes-missing"
  | "notes-reused"
  | "render-failure";

export interface RenderDiagnostic {
  severity: DiagnosticSeverity;
  code: DiagnosticCode;
  slideId: string | null;
  elementId: string | null;
  message: string;
}

export interface RenderSlidePlanInput {
  /** The deck: an array of slides carrying `plan`. Treated as untrusted planner output. */
  slides: unknown;
  /** Authoritative approved script supplied by the application. */
  approvedScript: ApprovedScriptInput;
  mode: RenderMode;
  /** If set, the PPTX is written here (only when a file is produced). */
  outputPath?: string;
  /**
   * Strict mode only: review decisions from TRUSTED application storage (never from the plan or a client flag).
   * Evaluated by P1 `evaluatePlanApproval` against the freshly recomputed validation result.
   */
  reviewDecisions?: readonly unknown[];
  validatorOptions?: ValidateSlidePlansOptions;
  /** Deck title for document properties only (never drawn on a slide). */
  deckTitle?: string;
}

export type RenderStatus = "rendered" | "rendered-with-layout-errors" | "blocked" | "failed";

export interface ManifestElement {
  elementId: string;
  /** "title" for the slide title. */
  role: "title" | "element";
  type: string;
  provenance: string;
  text: string;
  sources: { sectionId: string; quote: string }[];
  readingIndex: number;
  box: { x: number; y: number; w: number; h: number };
  fontPt: number;
}
export interface ManifestRelation {
  relationId: string;
  type: string;
  from: string;
  to: string;
  rendered: boolean;
  glyph: "arrow" | "divider" | "container" | null;
}
export interface ManifestSlide {
  slideId: string;
  order: number;
  layoutIntent: string;
  layout: string;
  elements: ManifestElement[];
  decorative: { elementId: string; shape: string | null; drawn: boolean }[];
  relations: ManifestRelation[];
  notes: {
    text: string;
    sourceSpans: { sectionId: string; startOffset: number; endOffset: number }[];
    reused: boolean;
  } | null;
}
export interface ContentManifest {
  rendererVersion: string;
  mode: RenderMode;
  scriptVersionId: string;
  validationState: PlanValidationState;
  reviewPending: boolean;
  approvalEstablished: boolean;
  /** Always true for P2 output: nothing here is a persisted/approved production deck. */
  notApprovedProductionDeck: true;
  reviewItemIds: string[];
  slides: ManifestSlide[];
}

export interface RenderResult {
  /** True only when a file was produced with no blocking diagnostics. */
  success: boolean;
  status: RenderStatus;
  mode: RenderMode;
  validationState: PlanValidationState;
  reviewPending: boolean;
  approvalEstablished: boolean;
  outputPath: string | null;
  buffer: Buffer | null;
  slideCount: number;
  layouts: { slideId: string; layoutIntent: string; layout: string | null }[];
  diagnostics: RenderDiagnostic[];
  manifest: ContentManifest | null;
  /** The freshly recomputed P1 validation result (never caller-supplied). */
  validation: PlanValidationResult;
}
