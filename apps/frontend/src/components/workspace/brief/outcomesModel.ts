import { LEARNING_OUTCOMES_MAX_COUNT, LEARNING_OUTCOME_MAX_LENGTH } from "@ai-course-builder/shared";

/**
 * UX-3C.5C/5D. Pure helpers of the Learning Outcomes editor. No React, no network. The limits are the SHARED ones the backend enforces
 * (packages/shared/src/schemas/canonicalBriefDraft.ts), so the editor can never offer what the server would reject.
 */

export interface OutcomeItem {
  /** Local identity only (keys, focus and announcements). Never persisted and never sent. */
  readonly key: string;
  readonly text: string;
}

let counter = 0;
export const newOutcomeKey = (): string => `o${(counter += 1)}`;

export const toItems = (outcomes: readonly string[]): OutcomeItem[] => outcomes.map((text) => ({ key: newOutcomeKey(), text }));

/** What would be sent: trimmed texts in order. Blank rows are not silently dropped - validateItems reports them. */
export const textsOf = (items: readonly OutcomeItem[]): string[] => items.map((item) => item.text.trim());

export type ValidationIssue = { kind: "empty"; index: number } | { kind: "too_long"; index: number } | { kind: "too_many" } | { kind: "none" };

export function validateItems(items: readonly OutcomeItem[]): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  if (items.length === 0) issues.push({ kind: "none" });
  if (items.length > LEARNING_OUTCOMES_MAX_COUNT) issues.push({ kind: "too_many" });
  items.forEach((item, index) => {
    const t = item.text.trim();
    if (t.length === 0) issues.push({ kind: "empty", index });
    else if (t.length > LEARNING_OUTCOME_MAX_LENGTH) issues.push({ kind: "too_long", index });
  });
  return issues;
}

export function describeIssue(issue: ValidationIssue): string {
  switch (issue.kind) {
    case "none":
      return "Add at least one learning outcome.";
    case "too_many":
      return `A course can have at most ${LEARNING_OUTCOMES_MAX_COUNT} learning outcomes.`;
    case "empty":
      return `Outcome ${String(issue.index + 1).padStart(2, "0")} is empty. Write it or remove it.`;
    case "too_long":
      return `Outcome ${String(issue.index + 1).padStart(2, "0")} is longer than ${LEARNING_OUTCOME_MAX_LENGTH} characters.`;
  }
}

export function moveItem<T>(items: readonly T[], from: number, to: number): T[] {
  if (from === to || from < 0 || to < 0 || from >= items.length || to >= items.length) return [...items];
  const next = [...items];
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved as T);
  return next;
}

/** True when the local list differs from the saved one (text compared after trimming, order significant). */
export function isDirty(items: readonly OutcomeItem[], saved: readonly string[]): boolean {
  const local = textsOf(items);
  return local.length !== saved.length || local.some((t, i) => t !== saved[i]?.trim());
}

/** "01", "02" ... for display. */
export const ordinal = (index: number): string => String(index + 1).padStart(2, "0");

/**
 * UX-3C.5CD.FIX1 (F8). Render-only emphasis of the ACTION PHRASE of an outcome: a leading learning verb (and a second verb joined by "and" / "or"), e.g. "Explain" or "Plan and
 * execute". The stored text is never changed - the caller renders `lead` in the emphasis style and `rest` after it, and `lead + rest` is always exactly the original text. When the
 * text does not start with a known verb there is no emphasis (never a guess).
 */
const ACTION_VERBS = new Set(
  (
    "analyse analyze apply assess build calculate choose classify compare compose configure construct create critique deliver demonstrate describe design develop diagnose " +
    "differentiate distinguish draft evaluate execute explain explore identify illustrate implement improve interpret justify list measure model organise organize plan practise " +
    "practice predict present prioritise prioritize produce recognise recognize recommend review select solve summarise summarize test understand use write"
  ).split(" "),
);
export function splitActionPhrase(text: string): { lead: string; rest: string } {
  const m = /^(\s*)([A-Za-z][A-Za-z-]*)((?:\s+(?:and|or)\s+[A-Za-z][A-Za-z-]*)?)/.exec(text);
  if (!m) return { lead: "", rest: text };
  const first = m[2]!;
  if (!ACTION_VERBS.has(first.toLowerCase())) return { lead: "", rest: text };
  const joined = m[3] ?? "";
  const second = joined ? joined.trim().split(/\s+/)[1] ?? "" : "";
  const keepSecond = joined !== "" && ACTION_VERBS.has(second.toLowerCase());
  const lead = m[1]! + first + (keepSecond ? joined : "");
  return { lead, rest: text.slice(lead.length) };
}
