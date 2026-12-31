import { z } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";
import { planElementTypeSchema, planRelationTypeSchema } from "@ai-course-builder/shared";
import { normalizeSchemaForAnthropic } from "../../../providers/ai/anthropicSchemaNormalizer";
import { SUPPORTED_LAYOUTS, type LayoutKind } from "../render/layoutEngine";
import { MAX_SLIDE_PLAN_SLIDES } from "../slidePlanLimits";
import { blocking, type PlannerDiagnostic } from "./plannerDiagnostics";

/**
 * Pre-15C Milestone P3A (OFFLINE). The Claude-facing DRAFT schema: the only shape a planner response may have.
 * It is deliberately different from the persisted `slidePlanSchema` (which is not changed) and from the production
 * `slideDeckAiOutputSchema` (which is not reused).
 *
 * What the model may propose: slide order (array order), titles, layout intent (one of the 7 layouts P2 supports),
 * visible elements and their roles, SENTENCE IDS (never quotes or offsets) as source evidence, summary text, relations
 * with evidence ids, narration sentence ids, decorative non-text elements and reading order.
 *
 * What it must not provide, and what is therefore rejected (not stripped): offsets, resolved spans, script version
 * or fingerprints, validation states, approvals, reviewer identities, review fingerprints, user-addition approvals,
 * quotes/sources/section ids, speaker notes, and any "provider-generated" provenance.
 *
 * The Anthropic wire dialect drops constraints such as max items and regex, and cannot express refinements. Local Zod
 * validation (this file) and the P1 validator remain the real enforcement.
 */
export const DRAFT_SCHEMA_VERSION = "p3a-draft-2";

/**
 * A4-R3-1 (D4): the ONE authoritative ceiling on slides in a single planner draft lives in `../slidePlanLimits` (shared
 * with the persistence boundary) and is re-exported here under its original name. A draft with more slides is REJECTED
 * whole (never truncated to fit). The draft schema and the planner prompt both read this constant.
 */
export { MAX_SLIDE_PLAN_SLIDES };

const sentenceId = z.string().min(1).max(40);
const sentenceIdList = z.array(sentenceId).max(30);
const idToken = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);

const layoutEnum = z.enum(SUPPORTED_LAYOUTS as unknown as [LayoutKind, ...LayoutKind[]]);

const draftTitleSchema = z
  .object({
    provenance: z.enum(["exact-quote", "faithful-summary"]),
    sentenceIds: sentenceIdList.min(1),
    /** Only for faithful-summary. For exact-quote the text is DERIVED from the script. */
    text: z.string().min(1).max(200).optional(),
  })
  .strict()
  .superRefine((t, ctx) => {
    if (t.provenance === "exact-quote" && t.text !== undefined)
      ctx.addIssue({
        code: "custom",
        path: ["text"],
        message: "an exact-quote title must not supply text; it is derived from the script",
      });
    if (t.provenance === "faithful-summary" && (t.text === undefined || t.text.trim() === ""))
      ctx.addIssue({
        code: "custom",
        path: ["text"],
        message: "a faithful-summary title needs its proposed text",
      });
  });

const draftElementSchema = z
  .object({
    id: idToken,
    type: planElementTypeSchema,
    provenance: z.enum(["exact-quote", "faithful-summary", "decorative-non-text"]),
    sentenceIds: sentenceIdList.optional(),
    text: z.string().min(1).max(400).optional(),
    readingOrder: z.number().int().min(0).max(100).optional(),
    shape: z.string().min(1).max(40).optional(),
  })
  .strict()
  .superRefine((e, ctx) => {
    const issue = (path: string, message: string) =>
      ctx.addIssue({ code: "custom", path: [path], message });
    const decorative = e.provenance === "decorative-non-text" || e.type === "decorative-shape";
    if (decorative) {
      if (e.provenance !== "decorative-non-text" || e.type !== "decorative-shape")
        issue(
          "provenance",
          "decorative elements need type decorative-shape and provenance decorative-non-text",
        );
      if (e.text !== undefined) issue("text", "a decorative element carries no text");
      if (e.sentenceIds !== undefined && e.sentenceIds.length > 0)
        issue("sentenceIds", "a decorative element cites no source");
      return;
    }
    if (e.shape !== undefined) issue("shape", "shape is only valid on decorative elements");
    if (!e.sentenceIds || e.sentenceIds.length === 0)
      issue("sentenceIds", "a visible element must cite at least one sentence id");
    if (e.provenance === "exact-quote" && e.text !== undefined)
      issue("text", "an exact-quote element must not supply text; it is derived from the script");
    if (e.provenance === "faithful-summary" && (e.text === undefined || e.text.trim() === ""))
      issue("text", "a faithful-summary element needs its proposed text");
  });

const draftRelationSchema = z
  .object({
    id: idToken,
    type: planRelationTypeSchema,
    from: idToken,
    to: idToken,
    evidenceSentenceIds: sentenceIdList.optional(),
  })
  .strict();

const draftNarrationSchema = z
  .object({
    sentenceIds: sentenceIdList.min(1),
    reuse: z.boolean().optional(),
  })
  .strict();

// ---- layout cardinality (mirrors the P2 layout engine; verified by tests that render draft-valid plans) -----------------
interface LayoutRule {
  allowed: string[];
  check(visible: { type: string }[]): string | null;
}
const count = (v: { type: string }[], t: string) => v.filter((x) => x.type === t).length;
export const DRAFT_LAYOUT_RULES: Record<LayoutKind, LayoutRule> = {
  "title-intro": {
    allowed: ["agenda-chip", "paragraph"],
    check: (v) =>
      count(v, "agenda-chip") > 5
        ? "at most 5 agenda chips"
        : count(v, "paragraph") > 1
          ? "at most one subtitle paragraph"
          : null,
  },
  "key-concept": {
    allowed: ["key-phrase", "paragraph", "callout", "card"],
    check: (v) =>
      count(v, "key-phrase") > 1
        ? "at most one key-phrase"
        : v.length - count(v, "key-phrase") > 4
          ? "at most 4 supporting elements"
          : v.length === 0
            ? "needs at least one visible element"
            : null,
  },
  "two-column-comparison": {
    allowed: ["card", "paragraph", "callout", "key-phrase"],
    check: (v) =>
      count(v, "card") !== 2
        ? "needs exactly 2 cards"
        : v.length - 2 > 1
          ? "at most one supporting band element"
          : null,
  },
  "three-card-overview": {
    allowed: ["card", "paragraph", "callout", "key-phrase"],
    check: (v) =>
      count(v, "card") !== 3
        ? "needs exactly 3 cards"
        : v.length - 3 > 1
          ? "at most one supporting band element"
          : null,
  },
  "process-sequence": {
    allowed: ["process-step", "key-phrase", "callout", "paragraph", "card"],
    check: (v) => {
      const steps = count(v, "process-step");
      if (steps < 2 || steps > 5) return "needs 2-5 process-steps";
      if (count(v, "key-phrase") > 1) return "at most one key-phrase";
      if (v.length - steps - count(v, "key-phrase") > 2)
        return "at most 2 other supporting elements";
      return null;
    },
  },
  "summary-takeaways": {
    allowed: ["card", "paragraph", "callout", "key-phrase"],
    check: (v) => (v.length < 1 || v.length > 6 ? "needs 1-6 items" : null),
  },
  "cards-and-steps": {
    allowed: ["card", "process-step"],
    check: (v) =>
      count(v, "card") !== 2
        ? "needs exactly 2 cards"
        : count(v, "process-step") < 1 || count(v, "process-step") > 4
          ? "needs 1-4 process-steps"
          : null,
  },
};

const draftSlideSchema = z
  .object({
    layoutIntent: layoutEnum,
    title: draftTitleSchema,
    elements: z.array(draftElementSchema).max(24),
    relations: z.array(draftRelationSchema).max(24).optional(),
    narration: z.array(draftNarrationSchema).max(24).optional(),
  })
  .strict()
  .superRefine((s, ctx) => {
    const issue = (path: (string | number)[], message: string) =>
      ctx.addIssue({ code: "custom", path, message });
    const ids = new Set<string>();
    s.elements.forEach((e, i) => {
      if (ids.has(e.id)) issue(["elements", i, "id"], `duplicate element id "${e.id}"`);
      ids.add(e.id);
    });
    const orders = new Set<number>();
    s.elements.forEach((e, i) => {
      if (e.readingOrder === undefined) return;
      if (orders.has(e.readingOrder))
        issue(["elements", i, "readingOrder"], `reading order ${e.readingOrder} is used twice`);
      orders.add(e.readingOrder);
    });
    const relIds = new Set<string>();
    (s.relations ?? []).forEach((r, i) => {
      if (relIds.has(r.id)) issue(["relations", i, "id"], `duplicate relation id "${r.id}"`);
      relIds.add(r.id);
      if (!ids.has(r.from)) issue(["relations", i, "from"], `unknown element "${r.from}"`);
      if (!ids.has(r.to)) issue(["relations", i, "to"], `unknown element "${r.to}"`);
      if (r.from === r.to)
        issue(["relations", i], "a relation cannot connect an element to itself");
    });
    const rule = DRAFT_LAYOUT_RULES[s.layoutIntent];
    const visible = s.elements.filter((e) => e.provenance !== "decorative-non-text");
    const wrong = visible.filter((e) => !rule.allowed.includes(e.type));
    if (wrong.length)
      issue(
        ["elements"],
        `layout ${s.layoutIntent} does not accept element type(s): ${[...new Set(wrong.map((w) => w.type))].join(", ")}`,
      );
    else {
      const msg = rule.check(visible);
      if (msg) issue(["elements"], `layout ${s.layoutIntent}: ${msg}`);
    }
  });

export const slidePlanDraftSchema = z
  .object({
    draftVersion: z.literal(DRAFT_SCHEMA_VERSION),
    slides: z.array(draftSlideSchema).min(1).max(MAX_SLIDE_PLAN_SLIDES),
  })
  .strict();
export type SlidePlanDraft = z.infer<typeof slidePlanDraftSchema>;
export type DraftSlide = z.infer<typeof draftSlideSchema>;

/** Keys that carry authority. A model response containing any of them anywhere is rejected, not stripped. */
export const FORBIDDEN_DRAFT_KEYS: readonly string[] = [
  "startoffset",
  "endoffset",
  "offset",
  "offsets",
  "spans",
  "resolved",
  "resolvedspans",
  "scriptversionid",
  "scriptfingerprint",
  "fingerprint",
  "reviewfingerprint",
  "validation",
  "validationstate",
  "state",
  "approved",
  "approval",
  "approvals",
  "approvalstatus",
  "decision",
  "decisions",
  "reviewer",
  "reviewerid",
  "reviewitems",
  "trustedadditionapprovals",
  "trusteduseradditionapprovals",
  "useradditionapproval",
  "planversion",
  "speakernotes",
  "notes",
  "quote",
  "quotes",
  "sources",
  "sectionid",
  "rendering",
];

function scanForbidden(value: unknown, path: string, out: PlannerDiagnostic[], depth = 0): void {
  if (depth > 12 || value === null || typeof value !== "object") return;
  if (Array.isArray(value)) {
    value.forEach((v, i) => scanForbidden(v, `${path}[${i}]`, out, depth + 1));
    return;
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const here = path ? `${path}.${k}` : k;
    if (FORBIDDEN_DRAFT_KEYS.includes(k.toLowerCase()))
      out.push(
        blocking(
          "forbidden-key",
          here,
          `"${k}" is authority-bearing application data and may not appear in a planner response`,
        ),
      );
    scanForbidden(v, here, out, depth + 1);
  }
}

export type ParseDraftOutcome =
  | { ok: true; draft: SlidePlanDraft; diagnostics: [] }
  | { ok: false; diagnostics: PlannerDiagnostic[] };

/** Parses an UNTRUSTED planner response. Never throws. */
export function parseClaudeDraft(rawText: string): ParseDraftOutcome {
  let json: unknown;
  try {
    json = JSON.parse(rawText);
  } catch {
    return {
      ok: false,
      diagnostics: [blocking("draft-json-invalid", "$", "the response is not valid JSON")],
    };
  }
  const forbidden: PlannerDiagnostic[] = [];
  scanForbidden(json, "", forbidden);
  if (forbidden.length) return { ok: false, diagnostics: forbidden };
  const parsed = slidePlanDraftSchema.safeParse(json);
  if (!parsed.success)
    return {
      ok: false,
      diagnostics: parsed.error.issues
        .slice(0, 50)
        .map((i) => blocking("draft-schema-invalid", i.path.join(".") || "$", i.message)),
    };
  return { ok: true, draft: parsed.data, diagnostics: [] };
}

/**
 * The schema TEXT embedded in the approved prompt (informational for the model). Its output is byte-identical to what
 * P3A/P3B-1 produced (root `$ref` + `definitions`, path-based `$ref`s for reused Zod nodes) so the approved prompt and
 * its fingerprint do not change. It is NOT what is sent as `output_config` (see `draftWireJsonSchema`).
 */
export function draftPromptJsonSchema(): Record<string, unknown> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const raw = zodToJsonSchema(slidePlanDraftSchema as any, "stage_output") as Record<
    string,
    unknown
  >;
  return normalizeSchemaForAnthropic(raw) as Record<string, unknown>;
}

/**
 * The JSON Schema sent as `output_config.format.schema` in a live request. P3B-2B.2A: fully INLINED (no `$ref`,
 * `$defs`, `definitions`, no named root). The first live request (HTTP 400, cause unconfirmed) carried six
 * path-based `$ref`s into arbitrary schema locations (zod-to-json-schema's default dedup of reused Zod nodes), a
 * form not documented as supported. Inlining removes that suspected cause; it does NOT prove API acceptance.
 * Experimental only: production providers use `toWireJsonSchema`/`normalizeSchemaForAnthropic` and are untouched.
 */
export function draftWireJsonSchema(): Record<string, unknown> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const raw = zodToJsonSchema(slidePlanDraftSchema as any, { $refStrategy: "none" }) as Record<
    string,
    unknown
  >;
  return normalizeSchemaForAnthropic(raw) as Record<string, unknown>;
}
