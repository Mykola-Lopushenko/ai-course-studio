import { useEffect, useId, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { IconCheckCircle, IconEdit, IconX } from "@/components/icons";
import type { AiRecommendation, ClarificationQuestion, RecommendationDecision } from "@ai-course-builder/shared";
import { BriefDisclosure } from "./BriefDisclosure";
import { BriefField } from "./BriefValues";
import { RecommendationValueEditor } from "./RecommendationValueEditor";
import { ACTION_LABELS, QUESTION_STATUS_LABELS, humanizeEnumText, humanizeKey, kindLabel, progressPercent, type ReviewCounts } from "./briefModel";
import { canEditValue, initialEditValue } from "./recommendationEditorModel";

export type RecommendationAction = "accepted" | "edited" | "ignored";
export type ReviewFilter = "all" | "pending" | "resolved";

/** The one in-flight Brief mutation, if any (the panel serializes them), so a row can show its own pending state. */
export interface PendingMutation {
  itemId: string;
  kind: RecommendationAction | "answered" | "skipped";
}

/** The most an answer may hold, from the shared answerClarificationQuestionSchema (answerText: 1-5000 characters). */
export const ANSWER_MAX_LENGTH = 5000;

const ROW = "flex min-w-0 flex-col gap-3 py-4 first:pt-0 last:pb-0 [&[hidden]]:hidden";

function entriesOf(value: Record<string, unknown> | null | undefined): Array<{ key: string; value: unknown }> {
  return value ? Object.entries(value).map(([key, v]) => ({ key, value: v })) : [];
}

/**
 * Every property that is actually present is shown, including false, 0, empty text, empty lists and null: a present value is never
 * displayed as missing. (null and empty text get their own honest wording; the shared renderer says "Not specified" for both.)
 */
function ValueList({ entries }: { entries: Array<{ key: string; value: unknown }> }) {
  return (
    <dl className="flex flex-col gap-4">
      {entries.map((entry) =>
        entry.value === null || entry.value === "" ? (
          <div key={entry.key} className="flex flex-col gap-0.5">
            <dt className="text-sm font-medium text-muted-foreground">{humanizeKey(entry.key)}</dt>
            <dd className="text-base text-muted-foreground">{entry.value === null ? "Not set" : "Empty text"}</dd>
          </div>
        ) : (
          <BriefField key={entry.key} fieldKey={entry.key} value={entry.value} />
        ),
      )}
    </dl>
  );
}

/** The value that applies to this decision, in plain language: the saved edit, the accepted suggestion, or the open suggestion. */
function ValueSummary({ recommendation, decision }: { recommendation: AiRecommendation; decision: RecommendationDecision | undefined }) {
  const action = decision?.action ?? "pending";
  if (action === "ignored") return null;
  const value = action === "edited" ? decision?.editedValueJson : recommendation.suggestedValueJson;
  const entries = entriesOf(value);
  const heading = action === "edited" ? "Your edited value" : action === "accepted" ? "Accepted value" : "Suggested value";
  if (entries.length === 0) {
    if (action === "edited" && decision?.editedValueJson) {
      // An explicitly saved empty value is a real decision, not a missing one: say so instead of showing nothing or the suggestion.
      return (
        <div className="flex flex-col gap-2 rounded-md bg-muted/40 px-3 py-3">
          <p className="text-sm font-medium text-muted-foreground">{heading}</p>
          <p className="text-base text-muted-foreground">Saved as an empty value (no properties).</p>
        </div>
      );
    }
    return action === "pending" ? (
      <p className="text-sm text-muted-foreground">This recommendation has no specific value to change. You can accept it as is or dismiss it.</p>
    ) : null;
  }
  return (
    <div className="flex flex-col gap-2 rounded-md bg-muted/40 px-3 py-3">
      <p className="text-sm font-medium text-muted-foreground">{heading}</p>
      <ValueList entries={entries} />
    </div>
  );
}

/**
 * One recommendation. `hidden` only hides the row (filtering); it stays mounted so an open editor and its draft survive.
 * The category is the recommendation's own `kind`; there is no title in the contract, so none is invented. Every action returns
 * whether it was saved: the editor closes only when it was.
 */
export function RecommendationRow({
  recommendation,
  decision,
  onDecide,
  busy,
  pendingKind,
  error,
  onClearError,
  onDirtyChange,
  hidden = false,
}: {
  recommendation: AiRecommendation;
  decision: RecommendationDecision | undefined;
  onDecide: (action: RecommendationAction, editedValueJson?: Record<string, unknown>) => Promise<boolean>;
  /** Any Brief mutation is in flight (they are serialized). */
  busy: boolean;
  /** Which action of THIS row is in flight, if any. */
  pendingKind: PendingMutation["kind"] | null;
  error: string | null;
  /** Forget this row's last save error (Cancel, or starting a new edit): it no longer describes anything on screen. */
  onClearError: () => void;
  /** Whether this row's open editor holds unsaved changes (false for an untouched editor and when it closes). */
  onDirtyChange?: (dirty: boolean) => void;
  hidden?: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const rowId = useId();
  // True only after THIS row's edit was saved by the server. It lives in the row, and the row is keyed by Brief version in the panel, so it
  // can never describe another recommendation or another version. Any new action on the row clears it.
  const [savedNotice, setSavedNotice] = useState(false);
  const action = decision?.action ?? "pending";
  const editStart = initialEditValue(recommendation.suggestedValueJson, decision?.editedValueJson);
  // Edit is offered only when something in the value can be changed with a structured control. Everything else (no value, an explicitly
  // saved empty value, nested-only or null-only values) keeps Accept and Dismiss and says so, instead of opening an unusable editor.
  const canEdit = canEditValue(editStart);
  const hasValue = Object.keys(editStart).length > 0 || decision?.action === "edited";
  const showNoEditNote = !canEdit && hasValue && action !== "ignored";
  return (
    <li hidden={hidden} aria-busy={pendingKind ? true : undefined} className={ROW}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-medium text-muted-foreground">{kindLabel(recommendation.kind)}</span>
        <Badge variant={action === "pending" ? "warning" : action === "ignored" ? "muted" : "success"} className="text-xs">
          {ACTION_LABELS[action] ?? humanizeEnumText(action)}
        </Badge>
      </div>
      <p className="whitespace-pre-wrap break-words text-base [overflow-wrap:anywhere]">{recommendation.summary}</p>
      {!editing && <ValueSummary recommendation={recommendation} decision={decision} />}
      {!editing && showNoEditNote && <p className="text-sm text-muted-foreground">This recommendation can't be edited directly. You can accept it as is or dismiss it.</p>}
      {/* The live region is always present so the text is announced when it appears; it collapses when empty. */}
      <p role="status" className="text-sm font-medium text-success empty:hidden">
        {savedNotice && !editing ? "Changes saved" : null}
      </p>

      {editing ? (
        <RecommendationValueEditor
          initial={editStart}
          isSaving={pendingKind === "edited"}
          blocked={busy && pendingKind !== "edited"}
          error={error}
          onDirtyChange={onDirtyChange}
          onSave={(value) => {
            setSavedNotice(false);
            void onDecide("edited", value).then((saved) => {
              if (saved) {
                setEditing(false);
                setSavedNotice(true);
              }
            });
          }}
          onCancel={() => {
            setEditing(false);
            setSavedNotice(false);
            onClearError();
          }}
        />
      ) : (
        <div className="flex flex-wrap gap-2">
          {/* State-aware actions (R5.FIX F1/F2). A resolved decision never offers a bare primary Accept: re-accepting an EDITED item would silently
              replace the user's saved value with the suggestion. A change of decision is offered only with a label that says what it changes. */}
          {action !== "accepted" && action !== "edited" && (
            <Button
              disabled={busy}
              aria-busy={pendingKind === "accepted" || undefined}
              onClick={() => {
                setSavedNotice(false);
                void onDecide("accepted");
              }}
            >
              <IconCheckCircle className="h-4 w-4" /> {pendingKind === "accepted" ? "Saving…" : action === "ignored" ? "Accept instead" : "Accept"}
            </Button>
          )}
          {canEdit && (
            <Button
              variant="outline"
              disabled={busy}
              onClick={() => {
                setSavedNotice(false);
                onClearError();
                setEditing(true);
              }}
            >
              <IconEdit className="h-4 w-4" /> {action === "edited" ? "Edit again" : "Edit"}
            </Button>
          )}
          {action === "edited" && (
            <Button
              variant="ghost"
              disabled={busy}
              aria-busy={pendingKind === "accepted" || undefined}
              aria-describedby={`${rowId}-replace-note`}
              onClick={() => {
                setSavedNotice(false);
                void onDecide("accepted");
              }}
            >
              <IconCheckCircle className="h-4 w-4" /> {pendingKind === "accepted" ? "Saving…" : "Use the suggested value instead"}
            </Button>
          )}
          {action !== "ignored" && (
            <Button
              variant="ghost"
              disabled={busy}
              aria-busy={pendingKind === "ignored" || undefined}
              onClick={() => {
                setSavedNotice(false);
                void onDecide("ignored");
              }}
            >
              <IconX className="h-4 w-4" /> {pendingKind === "ignored" ? "Saving…" : action === "pending" ? "Dismiss" : "Dismiss instead"}
            </Button>
          )}
        </div>
      )}
      {!editing && action === "edited" && (
        <p id={`${rowId}-replace-note`} className="text-sm text-muted-foreground">
          Your edited value is saved. Using the suggested value instead replaces it.
        </p>
      )}
      {!editing && error && (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      )}
    </li>
  );
}

export function ClarificationRow({
  question,
  onAnswer,
  busy,
  pendingKind,
  error,
  onDirtyChange,
  hidden = false,
}: {
  question: ClarificationQuestion;
  onAnswer: (status: "answered" | "skipped", answerText?: string) => Promise<boolean>;
  busy: boolean;
  pendingKind: PendingMutation["kind"] | null;
  error: string | null;
  /** Whether a typed answer has not been saved yet. An answered question has no field, so it is never dirty. */
  onDirtyChange?: (dirty: boolean) => void;
  hidden?: boolean;
}) {
  const [answerText, setAnswerText] = useState(question.answerText ?? "");
  const tooLong = answerText.length > ANSWER_MAX_LENGTH;
  const answerDirty = question.status !== "answered" && answerText.trim() !== "" && answerText.trim() !== (question.answerText ?? "").trim();
  useEffect(() => {
    onDirtyChange?.(answerDirty);
    return () => onDirtyChange?.(false);
  }, [answerDirty, onDirtyChange]);

  return (
    <li hidden={hidden} aria-busy={pendingKind ? true : undefined} className={ROW}>
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant={question.status === "pending" ? "warning" : question.status === "answered" ? "success" : "muted"} className="text-xs">
          {question.status === "answered" && <IconCheckCircle className="mr-1 h-3.5 w-3.5" aria-hidden="true" />}
          {QUESTION_STATUS_LABELS[question.status] ?? humanizeEnumText(question.status)}
        </Badge>
      </div>
      <p className="whitespace-pre-wrap break-words text-base font-medium [overflow-wrap:anywhere]">{question.question}</p>
      {question.reasonContext && <p className="whitespace-pre-wrap break-words text-sm text-muted-foreground [overflow-wrap:anywhere]">{question.reasonContext}</p>}
      {question.status === "answered" ? (
        <div className="flex flex-col gap-1 rounded-md border-l-2 border-primary bg-muted/50 px-3 py-2">
          <p className="text-sm font-medium text-muted-foreground">Your answer</p>
          <p className="whitespace-pre-wrap break-words text-base [overflow-wrap:anywhere]">{question.answerText}</p>
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          {question.status === "skipped" && <p className="text-sm text-muted-foreground">You skipped this question. You can still answer it.</p>}
          <Textarea
            aria-label={`Your answer to: ${question.question}`}
            aria-invalid={tooLong ? true : undefined}
            placeholder="Your answer..."
            value={answerText}
            onChange={(e) => setAnswerText(e.target.value)}
            rows={3}
          />
          {tooLong && <p className="text-sm text-danger">Answers can be up to 5,000 characters ({answerText.length.toLocaleString("en-US")} entered).</p>}
          <div className="flex flex-wrap gap-2">
            <Button
              disabled={busy || !answerText.trim() || tooLong}
              aria-busy={pendingKind === "answered" || undefined}
              onClick={() => void onAnswer("answered", answerText.trim())}
            >
              {pendingKind === "answered" ? "Saving…" : "Submit answer"}
            </Button>
            <Button variant="ghost" disabled={busy} aria-busy={pendingKind === "skipped" || undefined} onClick={() => void onAnswer("skipped")}>
              {pendingKind === "skipped" ? "Saving…" : "Skip"}
            </Button>
          </div>
        </div>
      )}
      {error && (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      )}
    </li>
  );
}

function pendingSummary(pending: number, total: number): string {
  return pending === 0 ? `All ${total} resolved` : `${pending} unresolved of ${total}`;
}

const FILTER_EMPTY: Record<Exclude<ReviewFilter, "all">, string> = {
  pending: "Nothing is waiting for a decision here.",
  resolved: "Nothing has been resolved here yet.",
};

/** A stable-per-item reporter, so a row's effect re-runs only when its own dirty state changes. */
const reporterCache = new WeakMap<object, Map<string, (dirty: boolean) => void>>();
function dirtyReporter(report: ((itemId: string, dirty: boolean) => void) | undefined, itemId: string): ((dirty: boolean) => void) | undefined {
  if (!report) return undefined;
  let byId = reporterCache.get(report);
  if (!byId) reporterCache.set(report, (byId = new Map()));
  let fn = byId.get(itemId);
  if (!fn) byId.set(itemId, (fn = (dirty) => report(itemId, dirty)));
  return fn;
}

function pendingFor(pending: PendingMutation | null, itemId: string | undefined): PendingMutation["kind"] | null {
  return pending && itemId !== undefined && pending.itemId === itemId ? pending.kind : null;
}

function errorFor(errors: Record<string, string>, itemId: string | undefined): string | null {
  return itemId !== undefined ? (errors[itemId] ?? null) : null;
}

function matchesFilter(filter: ReviewFilter, resolved: boolean): boolean {
  return filter === "all" || (filter === "resolved") === resolved;
}

export interface BriefReviewProps {
  recommendations: AiRecommendation[];
  decisionByKey: Map<string, RecommendationDecision>;
  questions: ClarificationQuestion[];
  counts: ReviewCounts;
  /** The in-flight mutation (all Brief mutations are serialized by the panel), and the last error per item id. */
  pending: PendingMutation | null;
  /** Another Brief operation (confirm, Re-run) is in progress, or the Brief could not be refreshed: decisions and answers are paused. */
  locked: boolean;
  errors: Record<string, string>;
  /** Resolve to true only when the change was saved. They never reject. */
  onDecide: (rec: AiRecommendation, action: RecommendationAction, editedValueJson?: Record<string, unknown>) => Promise<boolean>;
  /** Forget the last save error of one item (by id); used when an edit is cancelled or restarted. */
  onClearError: (itemId: string) => void;
  /** One item's unsaved-change state (by item id). Rows report false when they unmount. */
  onItemDirtyChange?: (itemId: string, dirty: boolean) => void;
  onAnswer: (q: ClarificationQuestion, status: "answered" | "skipped", answerText?: string) => Promise<boolean>;
}

/**
 * AI review: one flat surface with the heading, the real counts, a single progress indicator, All/Pending/Resolved filters and the two
 * item groups. Filtering only hides rows (they stay mounted), so unsaved answers and editor drafts are never lost. A recommendation is
 * resolved when its decision is accepted/edited/ignored; a question when it is answered or skipped. A missing decision counts as pending.
 */
export function BriefReview({ recommendations, decisionByKey, questions, counts, pending, locked, errors, onDecide, onClearError, onItemDirtyChange, onAnswer }: BriefReviewProps) {
  const [filter, setFilter] = useState<ReviewFilter>("all");
  const percent = progressPercent(counts);
  const recResolved = (rec: AiRecommendation) => (decisionByKey.get(rec.key)?.action ?? "pending") !== "pending";
  const recVisible = recommendations.filter((r) => matchesFilter(filter, recResolved(r))).length;
  const questionVisible = questions.filter((q) => matchesFilter(filter, q.status !== "pending")).length;
  const filters: Array<{ id: ReviewFilter; label: string; count: number }> = [
    { id: "all", label: "All", count: counts.total },
    { id: "pending", label: "Pending", count: counts.remaining },
    { id: "resolved", label: "Resolved", count: counts.resolved },
  ];

  return (
    <section aria-labelledby="brief-review-title" className="flex min-w-0 flex-col gap-5">
      <div className="flex flex-col gap-3">
        <h2 id="brief-review-title" className="text-xl font-semibold">
          AI review
        </h2>
        <p className="text-base text-foreground-secondary" role="status">
          {counts.total === 0
            ? "The analysis has no recommendations or questions for this brief."
            : counts.remaining === 0
              ? `All ${counts.total} review ${counts.total === 1 ? "item is" : "items are"} resolved.`
              : `${counts.remaining} of ${counts.total} review ${counts.total === 1 ? "item needs" : "items need"} your attention.`}
        </p>
        <div className="flex flex-col gap-2">
          <p className="text-sm text-muted-foreground">
            {counts.resolved} of {counts.total} resolved · {counts.remaining} remaining
          </p>
          <div
            role="progressbar"
            aria-label="Review items resolved"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent}
            aria-valuetext={`${counts.resolved} of ${counts.total} resolved`}
            className="h-2 w-full overflow-hidden rounded-full bg-muted"
          >
            <div className="h-full rounded-full bg-primary" style={{ width: `${percent}%` }} />
          </div>
        </div>
        {counts.total > 0 && (
          <div role="group" aria-label="Filter review items" className="flex flex-wrap gap-2">
            {filters.map((f) => (
              <Button key={f.id} variant={filter === f.id ? "secondary" : "outline"} aria-pressed={filter === f.id} onClick={() => setFilter(f.id)}>
                {f.label}
                <span className="text-muted-foreground">{f.count}</span>
              </Button>
            ))}
          </div>
        )}
      </div>
      {recommendations.length > 0 && (
        <BriefDisclosure
          title="Recommendations"
          summary={pendingSummary(counts.recommendationsPending, counts.recommendationsTotal)}
          defaultOpen={counts.recommendationsPending > 0}
        >
          {filter !== "all" && recVisible === 0 && <p className="text-base text-muted-foreground">{FILTER_EMPTY[filter]}</p>}
          <ul className="flex flex-col divide-y divide-border">
            {recommendations.map((rec) => (
              <RecommendationRow
                key={rec.key}
                recommendation={rec}
                decision={decisionByKey.get(rec.key)}
                busy={pending !== null || locked}
                pendingKind={pendingFor(pending, decisionByKey.get(rec.key)?.id)}
                error={errorFor(errors, decisionByKey.get(rec.key)?.id)}
                onClearError={() => {
                  const id = decisionByKey.get(rec.key)?.id;
                  if (id !== undefined) onClearError(id);
                }}
                onDirtyChange={dirtyReporter(onItemDirtyChange, decisionByKey.get(rec.key)?.id ?? rec.key)}
                hidden={!matchesFilter(filter, recResolved(rec))}
                onDecide={(action, edited) => onDecide(rec, action, edited)}
              />
            ))}
          </ul>
        </BriefDisclosure>
      )}
      {questions.length > 0 && (
        <BriefDisclosure
          title="Clarification questions"
          summary={pendingSummary(counts.questionsPending, counts.questionsTotal)}
          defaultOpen={counts.questionsPending > 0}
        >
          {filter !== "all" && questionVisible === 0 && <p className="text-base text-muted-foreground">{FILTER_EMPTY[filter]}</p>}
          <ul className="flex flex-col divide-y divide-border">
            {questions.map((q) => (
              <ClarificationRow
                key={q.id}
                question={q}
                busy={pending !== null || locked}
                pendingKind={pendingFor(pending, q.id)}
                error={errorFor(errors, q.id)}
                onDirtyChange={dirtyReporter(onItemDirtyChange, q.id)}
                hidden={!matchesFilter(filter, q.status !== "pending")}
                onAnswer={(status, text) => onAnswer(q, status, text)}
              />
            ))}
          </ul>
        </BriefDisclosure>
      )}
    </section>
  );
}
