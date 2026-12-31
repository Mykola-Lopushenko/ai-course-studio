import { useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { CanonicalBriefVersion, GenerationJob, LearningOutcomesOperation, LearningOutcomesProposal } from "@ai-course-builder/shared";
import { readCanonicalOutcomes } from "@ai-course-builder/shared";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { IconHornet } from "@/components/icons";
import { apiFetch } from "@/lib/api-client";
import { useStartGeneration } from "@/hooks/useGeneration";
import { useWorkspaceBalance } from "@/hooks/useBilling";
import { PendingAcceptanceNotice } from "./PendingAcceptanceNotice";
import { ordinal } from "./outcomesModel";

const STAGE = "learning_outcomes_edit";

const OPERATIONS: { value: LearningOutcomesOperation; label: string; wholeListOnly: boolean }[] = [
  { value: "improve_clarity", label: "Improve clarity", wholeListOnly: false },
  { value: "make_specific", label: "Make more specific", wholeListOnly: false },
  { value: "make_measurable", label: "Make measurable", wholeListOnly: false },
  { value: "suggest_additional", label: "Suggest additional outcomes", wholeListOnly: true },
  { value: "remove_overlap", label: "Remove overlapping outcomes", wholeListOnly: true },
  { value: "custom", label: "Custom instruction", wholeListOnly: false },
];

const QUOTE_FAILURES: Record<string, string> = {
  LEARNING_OUTCOMES_EXECUTION_UNAVAILABLE: "AI outcome suggestions aren't available right now. You can keep writing and editing your outcomes yourself.",
  LEARNING_OUTCOMES_BASE_CHANGED: "Your outcomes changed after this estimate was prepared. Save your draft and request a new estimate.",
  LEARNING_OUTCOMES_BASE_NOT_EDITABLE: "A newer version of this brief exists, so this one can't be edited with AI.",
};

/** Recovery read: the newest jobs of THIS stage for THIS course. Read-only; a paid result found here costs nothing to view. */
function useOutcomeJobs(courseId: string, enabled: boolean) {
  return useQuery({
    queryKey: ["generation-jobs", courseId, STAGE],
    enabled,
    queryFn: () => apiFetch<{ jobs: GenerationJob[] }>(`/api/generation/courses/${courseId}/jobs?stage=${STAGE}&limit=5`),
  });
}

export interface LearningOutcomesAiPanelProps {
  courseId: string;
  brief: CanonicalBriefVersion;
  aiAvailable: boolean;
  /** Local edits exist: AI works on SAVED outcomes, so these must be saved first. */
  dirty: boolean;
  /** The editor is open, the version is read-only or a conflict is unresolved: only the recovery notice (never a paid control) is shown. */
  controlsHidden?: boolean;
  /** The reviewer accepted a proposal: the editor opens with the proposed outcomes. Nothing is saved or confirmed. */
  onAccepted: (outcomes: string[]) => void;
}

/**
 * UX-3C.5C/5D (checkpoint E/G). AI Edit for the Learning Outcomes. Nothing here starts on its own: opening is explicit, the estimate is requested explicitly, the paid job is
 * created only by "Confirm and generate", and a proposal is only ever LOADED into the editor - saving and confirming stay separate, explicit, non-paid steps.
 */
export function LearningOutcomesAiPanel({ courseId, brief, aiAvailable, dirty, controlsHidden = false, onAccepted }: LearningOutcomesAiPanelProps) {
  const saved = readCanonicalOutcomes(brief.contentJson) ?? [];
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const [operation, setOperation] = useState<LearningOutcomesOperation>("improve_clarity");
  const [scopeIndex, setScopeIndex] = useState<number | "all">("all");
  const [instructions, setInstructions] = useState("");
  const [dismissedJobs, setDismissedJobs] = useState<Set<string>>(new Set());
  const generation = useStartGeneration(courseId, STAGE);
  const balance = useWorkspaceBalance(open);
  const jobs = useOutcomeJobs(courseId, open);

  const op = OPERATIONS.find((o) => o.value === operation)!;
  const scope = op.wholeListOnly || scopeIndex === "all" ? ({ kind: "all" } as const) : ({ kind: "one", index: scopeIndex } as const);
  const customMissing = operation === "custom" && instructions.trim().length === 0;
  // R5.FIX4: ONE rule for asking for an estimate, used by the button, the form submit (Enter) and "New estimate": AI works on the SAVED outcomes only, so unsaved edits, an empty saved list,
  // an empty custom instruction, an unresolved earlier acceptance or a request already in flight never produce an estimate request.
  const canRequestEstimate = !dirty && !customMissing && saved.length > 0 && generation.pendingAcceptance.phase !== "unresolved" && !generation.isQuoting;
  const available = balance.data?.balance?.availableCredits;
  const quote = generation.quote;
  const expired = quote !== null && new Date(quote.expiresAt).getTime() <= Date.now();
  const insufficient = typeof available === "number" && quote !== null && available < quote.estimatedCredits;
  const job = generation.job;
  const proposal = job?.learningOutcomesProposal ?? null;
  const failure = generation.startFailure;
  const failureMessage = failure?.code && QUOTE_FAILURES[failure.code] ? QUOTE_FAILURES[failure.code] : generation.error;

  // A proposal from an earlier session (closed tab, reload): the newest succeeded one that has not been dismissed.
  const recovered =
    proposal === null
      ? (jobs.data?.jobs ?? []).find((j) => j.status === "succeeded" && j.learningOutcomesProposal && !dismissedJobs.has(j.id) && j.id !== job?.id) ?? null
      : null;
  const shownJob = proposal !== null ? job! : recovered;
  const shownProposal: LearningOutcomesProposal | null = proposal ?? recovered?.learningOutcomesProposal ?? null;

  // F5: an acceptance whose outcome is unknown (credits may be reserved) stays visible and recoverable in EVERY state - AI gated, editing, read-only or conflicted.
  if (controlsHidden) return <PendingAcceptanceNotice pending={generation} />;

  if (!aiAvailable) {
    return (
      <div className="flex flex-col gap-3">
        <p className="text-sm text-foreground-secondary" data-testid="outcomes-ai-unavailable">
          AI suggestions for learning outcomes aren't available yet. You can write and edit your outcomes yourself.
        </p>
        <PendingAcceptanceNotice pending={generation} />
      </div>
    );
  }

  const aiButton = (
    <button
      ref={triggerRef}
      type="button"
      aria-expanded={open}
      onClick={() => setOpen((v) => !v)}
      className={
        "inline-flex h-9 w-fit items-center gap-2 rounded-md px-3 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 " +
        (open ? "bg-ai text-ai-foreground hover:bg-ai-hover active:bg-ai-active" : "bg-ai-ink text-ai hover:text-ai-hover active:text-ai-active")
      }
    >
      <IconHornet className="h-4 w-4" /> AI Edit
    </button>
  );

  return (
    <div className="flex flex-col gap-3">
      {aiButton}
      {/* F5: visible even while the panel is closed - credits may be reserved by an acceptance whose outcome is not known yet (reload, re-authentication, lost response). */}
      <PendingAcceptanceNotice pending={generation} />
      {open && (
        <div role="region" aria-label="AI suggestions for learning outcomes" className="flex flex-col gap-5 rounded-lg border border-ai-ink bg-ai-ink p-4 text-ai-ink-foreground ring-1 ring-inset ring-ai-ink-foreground/10 sm:p-5">
          {shownProposal !== null && shownJob !== null ? (
            <ProposalCompare
              proposal={shownProposal}
              applicable={shownProposal.baseVersionId === brief.id && shownProposal.baseRevision === brief.revision}
              onAccept={() => {
                onAccepted([...shownProposal.proposedOutcomes]);
                setDismissedJobs((s) => new Set(s).add(shownJob.id));
                if (proposal !== null) generation.reset();
                setOpen(false);
              }}
              onReject={() => {
                setDismissedJobs((s) => new Set(s).add(shownJob.id));
                if (proposal !== null) generation.reset();
              }}
            />
          ) : generation.isPolling || (job && (job.status === "queued" || job.status === "running")) ? (
            <div className="flex flex-col gap-3" role="status">
              <p className="text-sm">{job?.status === "running" ? "Generating suggestions…" : "Waiting to start…"}</p>
              {job?.status === "queued" ? (
                <Button size="sm" variant="outline" onClick={() => generation.cancel()} disabled={generation.isCancelling}>
                  Cancel request
                </Button>
              ) : (
                <>
                  <p className="text-xs text-ai-ink-foreground/80">This is already running and can't be cancelled. You can stop waiting; it will finish in the background and you can come back to the result.</p>
                  <Button size="sm" variant="outline" onClick={() => generation.reset()}>
                    Stop waiting
                  </Button>
                </>
              )}
              {generation.cancelNotice && <p role="alert" className="text-xs">{generation.cancelNotice.message}</p>}
            </div>
          ) : job && job.status !== "succeeded" ? (
            <div className="flex flex-col gap-2" role="alert">
              <p className="text-sm">{job.errorMessage ?? "This request didn't produce a usable suggestion."}</p>
              <p className="text-xs text-ai-ink-foreground/80">Reserved credits for a request that fails or is cancelled are returned.</p>
              <Button size="sm" variant="outline" className="w-fit" onClick={() => generation.reset()}>
                Back
              </Button>
            </div>
          ) : quote ? (
            <div className="flex flex-col gap-4">
              <div>
                <h3 className="text-base font-semibold">Review the estimate</h3>
                <p className="text-sm text-ai-ink-foreground/80">Nothing has been reserved or charged yet.</p>
              </div>
              <dl className="grid grid-cols-1 gap-3 text-sm sm:grid-cols-3">
                <div className="flex flex-col gap-0.5 rounded-md bg-ai-ink-foreground/10 px-3 py-2">
                  <dt className="text-ai-ink-foreground/80">Reserved at most</dt>
                  <dd className="text-lg font-semibold">{quote.estimatedCredits} credits</dd>
                </div>
                <div className="flex flex-col gap-0.5 rounded-md bg-ai-ink-foreground/10 px-3 py-2">
                  <dt className="text-ai-ink-foreground/80">You're charged for</dt>
                  <dd className="font-medium">Actual usage only, never more than the reservation</dd>
                </div>
                <div className="flex flex-col gap-0.5 rounded-md bg-ai-ink-foreground/10 px-3 py-2">
                  <dt className="text-ai-ink-foreground/80">Unused credits</dt>
                  <dd className="font-medium">Returned when the request finishes</dd>
                </div>
              </dl>
              <p className="text-sm">
                {typeof available === "number" ? (
                  <>
                    Available balance: <strong>{available}</strong> credits.{" "}
                  </>
                ) : null}
                Rejecting a finished suggestion doesn't refund its cost.
              </p>
              {expired && <p role="alert" className="text-sm font-medium">This estimate expired. Request a new one to continue.</p>}
              {insufficient && <p role="alert" className="text-sm font-medium">Your balance is lower than the amount that would be reserved.</p>}
              <div className="flex flex-wrap gap-2">
                <Button
                  size="sm"
                  className="bg-ai text-ai-foreground hover:bg-ai-hover active:bg-ai-active"
                  disabled={generation.isStarting || expired || insufficient}
                  onClick={() => void generation.confirmQuote()}
                >
                  {generation.isStarting ? "Starting…" : "Confirm and generate"}
                </Button>
                <Button size="sm" variant="outline" disabled={generation.isStarting} onClick={() => generation.clearQuote()}>
                  Cancel
                </Button>
                {expired && (
                  <Button size="sm" variant="outline" disabled={!canRequestEstimate} onClick={() => void generation.requestQuote(buildInput())}>
                    New estimate
                  </Button>
                )}
              </div>
              {failureMessage && !generation.pendingAcceptance.lastDefinitive && generation.pendingAcceptance.phase === "none" && <p role="alert" className="text-sm">{failureMessage}</p>}
            </div>
          ) : (
            <form
              className="flex flex-col gap-3"
              onSubmit={(e) => {
                e.preventDefault();
                if (!canRequestEstimate) return; // the same rule as the button: Enter in the instruction box can never bypass it
                void generation.requestQuote(buildInput());
              }}
            >
              {dirty && <p role="alert" className="text-sm">Save your changes first - AI works on the saved outcomes, so nothing you typed is lost or ignored.</p>}
              <fieldset className="flex min-w-0 flex-col gap-2 border-0 p-0">
                <legend className="mb-1 text-sm font-semibold">1. What should it do?</legend>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  {OPERATIONS.map((o) => (
                    <ChoiceCard key={o.value} name="outcomes-ai-operation" value={o.value} checked={operation === o.value} onChange={() => setOperation(o.value)}>
                      <span className="font-medium">{o.label}</span>
                      {o.wholeListOnly && <span className="text-xs text-ai-ink-foreground/80">Works on the whole list</span>}
                    </ChoiceCard>
                  ))}
                </div>
              </fieldset>
              <fieldset className="flex min-w-0 flex-col gap-2 border-0 p-0" disabled={op.wholeListOnly}>
                <legend className="mb-1 text-sm font-semibold">2. Apply to</legend>
                {op.wholeListOnly && <p className="text-xs text-ai-ink-foreground/80">This action always looks at the whole list.</p>}
                <div className="flex max-h-72 flex-col gap-2 overflow-y-auto pr-1">
                  <ChoiceCard name="outcomes-ai-scope" value="all" checked={op.wholeListOnly || scopeIndex === "all"} onChange={() => setScopeIndex("all")}>
                    <span className="font-medium">The whole list</span>
                    <span className="text-xs text-ai-ink-foreground/80">{saved.length} {saved.length === 1 ? "outcome" : "outcomes"}</span>
                  </ChoiceCard>
                  {saved.map((text, i) => (
                    <ChoiceCard key={i} name="outcomes-ai-scope" value={String(i)} checked={!op.wholeListOnly && scopeIndex === i} onChange={() => setScopeIndex(i)}>
                      <span className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-2">
                        <span aria-hidden className="font-mono tabular-nums text-ai-ink-foreground/70">{ordinal(i)}</span>
                        <span className="line-clamp-2 break-words [overflow-wrap:anywhere]">
                          <span className="sr-only">Outcome {i + 1}: </span>
                          {text}
                        </span>
                      </span>
                    </ChoiceCard>
                  ))}
                </div>
              </fieldset>
              {operation === "custom" && (
                <div className="flex flex-col gap-1">
                  <label htmlFor="outcomes-ai-instruction" className="text-sm font-semibold">
                    Your instruction
                  </label>
                  <Textarea id="outcomes-ai-instruction" className="bg-surface text-foreground" rows={3} maxLength={1000} value={instructions} onChange={(e) => setInstructions(e.target.value)} />
                  <p className="text-xs text-ai-ink-foreground/80">{instructions.length} / 1000</p>
                </div>
              )}
              {failureMessage && !generation.pendingAcceptance.lastDefinitive && generation.pendingAcceptance.phase === "none" && <p role="alert" className="text-sm">{failureMessage}</p>}
              <div>
                <div className="flex flex-wrap gap-2">
                  <Button size="sm" type="submit" className="bg-ai text-ai-foreground hover:bg-ai-hover active:bg-ai-active" disabled={!canRequestEstimate}>
                    {generation.isQuoting ? "Getting estimate…" : "Get estimate"}
                  </Button>
                  {/* R5.FIX5 (F4): only CLOSES this configuration panel. It requests nothing, reserves nothing and never touches an accepted job, a recoverable proposal or an unresolved
                      acceptance (those live in the generation hook and the saved-jobs query, not in this panel's open state). Focus goes back to the trigger. */}
                  <Button size="sm" type="button" variant="outline" onClick={closePanel}>
                    Cancel
                  </Button>
                </div>
                <p className="mt-2 text-xs text-ai-ink-foreground/80">Nothing is reserved or charged until you confirm the estimate.</p>
              </div>
            </form>
          )}
        </div>
      )}
    </div>
  );

  function closePanel() {
    setOpen(false);
    triggerRef.current?.focus();
  }

  function buildInput(): Record<string, unknown> {
    return {
      baseVersionId: brief.id,
      baseRevision: brief.revision,
      operation,
      scope,
      ...(operation === "custom" ? { instructions: instructions.trim() } : {}),
    };
  }
}

function ProposalCompare({
  proposal,
  applicable,
  onAccept,
  onReject,
}: {
  proposal: LearningOutcomesProposal;
  applicable: boolean;
  onAccept: () => void;
  onReject: () => void;
}) {
  return (
    <div className="flex flex-col gap-4">
      {!applicable && (
        <p role="alert" className="rounded-md bg-ai-ink-foreground/10 px-3 py-2 text-sm">
          This suggestion was made for an earlier version of your outcomes, so it can't be applied. You can still read it.
        </p>
      )}
      <div>
        <h3 className="text-base font-semibold">Suggested changes</h3>
        <p className="text-sm text-ai-ink-foreground/80">Compare the original with the proposal. Nothing changes until you accept and save.</p>
      </div>
      {/* Stacked on a phone, two balanced columns from md up. */}
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2 md:gap-6">
        <Column title="Original" outcomes={proposal.originalOutcomes} />
        <Column title="Proposed" outcomes={proposal.proposedOutcomes} original={proposal.originalOutcomes} />
      </div>
      {proposal.rationale && <p className="max-w-prose text-sm text-ai-ink-foreground/90">{proposal.rationale}</p>}
      <div className="flex flex-wrap gap-2">
        {applicable && (
          <Button size="sm" className="bg-ai text-ai-foreground hover:bg-ai-hover active:bg-ai-active" onClick={onAccept}>
            Accept and edit
          </Button>
        )}
        <Button size="sm" variant="outline" onClick={onReject}>
          {applicable ? "Reject" : "Dismiss"}
        </Button>
      </div>
      {applicable && <p className="text-xs text-ai-ink-foreground/80">Accepting opens the proposed outcomes in the editor. Nothing is saved or confirmed until you do it.</p>}
    </div>
  );
}

/** One column of the comparison. With `original`, each proposed line says in words whether it is New, Changed or Unchanged (never colour alone). */
function Column({ title, outcomes, original }: { title: string; outcomes: readonly string[]; original?: readonly string[] }) {
  return (
    <section aria-label={title} className="min-w-0 rounded-md bg-ai-ink-foreground/5 p-3">
      <h4 className="mb-3 text-xs font-medium uppercase tracking-[0.12em] text-ai-ink-foreground/80">{title}</h4>
      <ol className="flex flex-col gap-3 text-sm">
        {outcomes.map((o, i) => {
          const change = original === undefined ? null : i >= original.length ? "New" : original[i] !== o ? "Changed" : "Unchanged";
          return (
            <li key={i} className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-2">
              <span aria-hidden className="font-mono tabular-nums text-ai-ink-foreground/70">{ordinal(i)}</span>
              <span className="flex min-w-0 flex-col gap-1">
                <span className="break-words [overflow-wrap:anywhere]">{o}</span>
                {change && change !== "Unchanged" && <span className="w-fit rounded-full bg-ai px-2 py-0.5 text-xs font-medium text-ai-foreground">{change}</span>}
              </span>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

/** A native radio (keyboard and screen-reader behaviour for free) presented as a selectable row. The input stays in the accessibility tree; focus shows on the row. */
function ChoiceCard({
  name,
  value,
  checked,
  onChange,
  children,
}: {
  name: string;
  value: string;
  checked: boolean;
  onChange: () => void;
  children: React.ReactNode;
}) {
  return (
    <label className="relative block cursor-pointer has-[:disabled]:cursor-not-allowed has-[:disabled]:opacity-60">
      <input type="radio" name={name} value={value} checked={checked} onChange={onChange} className="peer sr-only" />
      <span className="flex min-h-11 flex-col justify-center gap-0.5 rounded-md border border-ai-ink-foreground/20 px-3 py-2 text-sm transition-colors peer-checked:border-ai peer-checked:bg-ai/15 peer-hover:bg-ai-ink-foreground/10 peer-focus-visible:ring-2 peer-focus-visible:ring-ai">
        {children}
      </span>
    </label>
  );
}
