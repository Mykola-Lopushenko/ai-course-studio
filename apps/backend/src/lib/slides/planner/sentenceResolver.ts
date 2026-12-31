import {
  findSection,
  resolveSourceRef,
  sectionText,
  type ApprovedScriptInput,
} from "../sourceSpanResolver";
import {
  verifyIndexAgainstScript,
  type IndexedSentence,
  type SentenceIndex,
} from "./sentenceIndexer";
import { blocking, type PlannerDiagnostic } from "./plannerDiagnostics";

/**
 * Pre-15C Milestone P3A (OFFLINE). Application-side resolution of model-selected sentence ids.
 *
 * The selection is UNTRUSTED. This module never concatenates sentences across a gap and never "fills in" a skipped
 * sentence: a resolved run is always an actual contiguous substring of the approved script. Each run is also
 * checked against the P1 resolver so that a quote P1 would call ambiguous is blocked here with a diagnostic
 * instead of being passed on and hoped for.
 */
export interface ResolvedRun {
  sectionId: string;
  sentenceIds: string[];
  /** UTF-16 offsets into `sectionText`, end exclusive. Application-computed. */
  startOffset: number;
  endOffset: number;
  /** `sectionText.slice(startOffset, endOffset)` of the CANONICAL script. */
  text: string;
}

export type ResolveOutcome =
  | { ok: true; runs: ResolvedRun[]; diagnostics: [] }
  | { ok: false; diagnostics: PlannerDiagnostic[] };

export interface ResolveOptions {
  /** `single-run`: the ids must form ONE contiguous quote (exact quotes). `multi-run`: separate runs are kept separate. */
  mode: "single-run" | "multi-run";
  /** Location of the selection in the draft, used in diagnostics. */
  path: string;
  /** Narration only: runs may be listed out of source order (P1 reviews narration order). Default false. */
  allowReorder?: boolean;
  /** Default true: an empty selection is rejected. */
  requireEvidence?: boolean;
}

const ID_SHAPE = /^[0-9a-f]{8}-S\d{3,}$/;

export class SentenceResolver {
  private readonly byId = new Map<string, { s: IndexedSentence; pos: number }>();
  private readonly integrity: PlannerDiagnostic[];

  constructor(
    private readonly script: ApprovedScriptInput,
    private readonly index: SentenceIndex,
  ) {
    this.integrity = verifyIndexAgainstScript(script, index);
    if (this.integrity.length === 0)
      index.sentences.forEach((s, pos) => this.byId.set(s.id, { s, pos }));
  }

  /** Blocking diagnostics when the index is not the one derived from this exact script (empty when sound). */
  get integrityDiagnostics(): readonly PlannerDiagnostic[] {
    return this.integrity;
  }

  resolve(ids: readonly unknown[], opts: ResolveOptions): ResolveOutcome {
    if (this.integrity.length) return { ok: false, diagnostics: [...this.integrity] };
    const fail = (d: PlannerDiagnostic[]): ResolveOutcome => ({ ok: false, diagnostics: d });
    const path = opts.path;
    if (!Array.isArray(ids)) return fail([blocking("empty-selection", path, "not a list of ids")]);
    if (ids.length === 0) {
      if (opts.requireEvidence === false) return { ok: true, runs: [], diagnostics: [] };
      return fail([blocking("empty-selection", path, "a source selection is required but empty")]);
    }
    const problems: PlannerDiagnostic[] = [];
    const seen = new Set<string>();
    const picked: { s: IndexedSentence; pos: number }[] = [];
    ids.forEach((raw, i) => {
      const where = `${path}[${i}]`;
      if (typeof raw !== "string") {
        problems.push(blocking("unknown-sentence-id", where, "a sentence id must be a string"));
        return;
      }
      if (seen.has(raw)) {
        problems.push(blocking("duplicate-sentence-id", where, `sentence id "${raw}" is repeated`));
        return;
      }
      seen.add(raw);
      const hit = this.byId.get(raw);
      if (!hit) {
        const foreign = ID_SHAPE.test(raw) && !raw.startsWith(`${this.index.idPrefix}-`);
        problems.push(
          blocking(
            foreign ? "foreign-sentence-id" : "unknown-sentence-id",
            where,
            foreign
              ? `sentence id "${raw}" belongs to another script or script version`
              : `sentence id "${raw}" does not exist in the sentence index`,
          ),
        );
        return;
      }
      picked.push(hit);
    });
    if (problems.length) return fail(problems);

    // group into contiguous runs, in the order the ids were given
    const groups: { s: IndexedSentence; pos: number }[][] = [];
    for (const p of picked) {
      const cur = groups[groups.length - 1];
      const last = cur?.[cur.length - 1];
      if (cur && last && p.pos === last.pos + 1 && p.s.sectionId === last.s.sectionId) cur.push(p);
      else groups.push([p]);
    }
    // ordering
    const ascending = picked.every(
      (p, i) => i === 0 || p.pos > (picked[i - 1] as { pos: number }).pos,
    );
    if (!ascending && !opts.allowReorder)
      return fail([
        blocking("out-of-order-selection", path, "sentence ids must be listed in source order"),
      ]);
    if (opts.mode === "single-run" && groups.length !== 1)
      return fail([
        blocking(
          "noncontiguous-selection",
          path,
          `the selection is ${groups.length} separate passages; a single exact quote needs one contiguous passage (sentences are never joined across a gap)`,
        ),
      ]);

    const runs: ResolvedRun[] = [];
    for (const g of groups) {
      const first = g[0] as { s: IndexedSentence };
      const last = g[g.length - 1] as { s: IndexedSentence };
      const found = findSection(this.script, first.s.sectionId);
      if (found === "missing" || found === "duplicate")
        return fail([blocking("unresolvable-source-quote", path, "the section is not usable")]);
      const text = sectionText(found.section).slice(first.s.startOffset, last.s.endOffset);
      const ref = resolveSourceRef(this.script, { sectionId: first.s.sectionId, quote: text });
      if (ref.status === "ambiguous")
        return fail([
          blocking(
            "ambiguous-source-quote",
            path,
            `the passage ${g.map((x) => x.s.id).join(",")} occurs ${ref.matchCount} times in its section, so P1 cannot validate it uniquely`,
          ),
        ]);
      if (
        ref.status !== "unique" ||
        ref.startOffset !== first.s.startOffset ||
        ref.endOffset !== last.s.endOffset
      )
        return fail([
          blocking(
            "unresolvable-source-quote",
            path,
            `the passage ${g.map((x) => x.s.id).join(",")} does not resolve to its own location (${ref.status})`,
          ),
        ]);
      runs.push({
        sectionId: first.s.sectionId,
        sentenceIds: g.map((x) => x.s.id),
        startOffset: first.s.startOffset,
        endOffset: last.s.endOffset,
        text,
      });
    }
    return { ok: true, runs, diagnostics: [] };
  }

  /** Ordered sentence ids of one section body (excluding the heading). */
  contentIds(sectionId: string): string[] {
    return this.index.sentences
      .filter((s) => s.sectionId === sectionId && s.kind === "sentence")
      .map((s) => s.id);
  }
}

export function createSentenceResolver(
  script: ApprovedScriptInput,
  index: SentenceIndex,
): SentenceResolver {
  return new SentenceResolver(script, index);
}
