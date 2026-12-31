import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { IconAlertTriangle, IconLoader } from "@/components/icons";
import type { UseStartGenerationResult } from "@/hooks/useGeneration";
import { useWorkspaceBalance } from "@/hooks/useBilling";

/**
 * Human-readable noun per generation stage (the backend's existing stage
 * values - see generation.ts), used to make the active-generation heading
 * specific ("Generating script..." rather than a generic "Generating...").
 * outline_module/outline_lesson (the targeted-regeneration stages
 * OutlineRegenerateDialog already starts jobs with) already carry enough
 * specificity on their own, so no extra display-label prop was needed on
 * top of this map.
 */
const STAGE_NOUNS: Record<string, string> = {
  brief_analysis: "brief analysis",
  research: "research",
  strategy: "strategy",
  outline: "outline",
  outline_module: "module",
  outline_lesson: "lesson",
  script: "script",
  // TASK "AI-ASSISTED SCRIPT EDITING": this component is reused as-is (no
  // other change in this file) for the "script_edit" stage's own
  // starting/queued/running/error presentation - only this one noun entry
  // was added so its heading reads "Generating script edit..." rather than
  // falling back to the generic "Generating content...". The succeeded
  // state is never reached through THIS component for "script_edit" -
  // ScriptEditForm renders its own proposal preview instead once the job
  // succeeds (see LessonScriptPanel.tsx), so no change was needed to this
  // file's succeeded-state branch.
  script_edit: "script edit",
  slides: "slides",
  // A4-M1: Slide Plan v2 generation (stage "slide_plan"); without this entry the heading would read "Generating content...".
  slide_plan: "slide plan",
  voice: "audio",
};

const TARGETED_REGEN_STAGES = new Set(["outline_module", "outline_lesson"]);

type ActivePhase = "starting" | "queued" | "running";

/**
 * "Generating script...", "Preparing module regeneration...", etc. - see
 * STAGE_NOUNS/TARGETED_REGEN_STAGES above. Falls back to "content" for any
 * future stage this map doesn't yet know about, so a new stage degrades
 * gracefully instead of rendering "undefined".
 */
function stageHeading(stage: string, phase: ActivePhase): string {
  const noun = STAGE_NOUNS[stage] ?? "content";
  const isTargetedRegen = TARGETED_REGEN_STAGES.has(stage);
  if (phase === "running") return `${isTargetedRegen ? "Regenerating" : "Generating"} ${noun}...`;
  const kind = isTargetedRegen ? "regeneration" : "generation";
  return `${phase === "queued" ? "Preparing" : "Starting"} ${noun} ${kind}...`;
}

/**
 * Shared queued/running/succeeded/failed presentation for any panel driving
 * a generation job through useStartGeneration - keeps the job-status UI (and
 * its cancel semantics) in one place rather than reimplementing it per
 * stage.
 *
 * Task "Improve shared generation-in-progress UX across the app": the
 * starting/queued/running states previously rendered as a single line of
 * muted text ("Requesting a quote and starting the job...", a plain
 * "Queued"/"Running" badge) - easy to miss, so a Generate click could read
 * as if nothing happened. All three now share one visually prominent,
 * primary-tinted surface (bordered container, decorative spinner,
 * stage-aware heading, and an explicit Starting/Queued/Running word kept in
 * text for accessibility - the spinner/color never carry that information
 * alone). Every existing consumer of this component (Research, Strategy,
 * canonical-brief analysis, Outline, targeted Outline module/lesson
 * regeneration, Script, Slides) picks this up automatically just by
 * continuing to render <GenerationJobStatus generation={generation} />;
 * none needed a one-off loading UI of its own. Succeeded/error presentation
 * below is unchanged from before this task.
 */
export function GenerationJobStatus({ generation }: { generation: UseStartGenerationResult }) {
  const { job, isPolling, isStarting, isCancelling, cancelNotice, error, cancel, lastQuote, stage } = generation;

  // Design decision 9 (successful-generation UX): refetched only once a
  // job has actually succeeded - useWorkspaceBalance.ts's own `enabled`
  // gate means this never fires for every other render of whatever panel
  // hosts this component. The financial synchronization is NOT done here
  // and not in the result callback: useGeneration.ts's financial effect
  // (settleTerminalJob, hooks/financialSync.ts) refreshes this same query
  // key - and the credit history - once per job when it reaches ANY settled
  // status, and the AppShell known-job observer does the same when this
  // panel is no longer mounted. So this read picks up the
  // POST-reconciliation balance, not a stale one.
  const succeeded = job?.status === "succeeded";
  const balanceQuery = useWorkspaceBalance(succeeded);

  // isStarting covers the gap between clicking Generate and a job existing
  // to poll; isPolling (job queued/running) covers everything after. Both
  // share one prominent surface so there is no point between clicking
  // Generate and the job finishing where the page looks unchanged.
  if (isStarting || isPolling) {
    const phase: ActivePhase = isStarting ? "starting" : job?.status === "running" ? "running" : "queued";
    const stateWord = phase === "starting" ? "Starting" : phase === "running" ? "Running" : "Queued";
    // TASK "MAKE SCRIPT SECTIONS THE CANONICAL NARRATION SOURCE", item 12:
    // `items-center` (not `items-start`) so the Cancel button is vertically
    // centered against the whole row - icon plus the two-line heading/badge
    // + "This can take a little while..." text block - instead of pinned
    // to the top of it. The icon's old `mt-0.5` existed only to nudge it
    // down to roughly align with the first text line under `items-start`;
    // with `items-center` doing that alignment for every child
    // automatically, that nudge is no longer needed (and would now just
    // push the icon off-center).
    return (
      <div className="flex items-center gap-3 rounded-md border border-primary/40 bg-primary/10 px-4 py-3">
        <IconLoader aria-hidden="true" className="h-5 w-5 shrink-0 animate-spin text-primary" />
        <div className="flex flex-1 flex-col gap-1">
          <div className="flex flex-wrap items-center gap-2">
            <p className="text-sm font-semibold text-primary">{stageHeading(stage, phase)}</p>
            {/* The word itself (not just the heading/color) is the
                accessible, always-present signal of which active state
                this is - see Task section 8. */}
            <Badge variant="default">{stateWord}</Badge>
          </div>
          <p className="text-sm text-muted-foreground">
            This can take a little while - feel free to keep working elsewhere.
          </p>
          {/* R3-4D.5.C.1: a failed cancel request is reported distinctly (HTTP 409 conflict vs an uncertain outcome); the job and the balance are refetched. */}
          {cancelNotice && (
            <p role="status" data-cancel-notice={cancelNotice.kind} className="text-sm text-danger">
              {cancelNotice.message}
            </p>
          )}
        </div>
        {/* No job exists yet while isStarting, so there's nothing to
            cancel - same as before this task.
            TASK "CORRECT SCRIPT OUTPUT BUDGET AFTER CONFIRMED TRUNCATION",
            item 5: destructive/red, not the neutral "outline" look this
            used before - cancelling an in-flight generation discards that
            attempt (and, in the common case, its provider cost/credits),
            so it reads the same way every other irreversible/destructive
            action in this app already does (see OutlineVersionPanel.tsx's
            delete actions). This is the ONE shared component every
            generation flow (brief analysis, Outline, targeted Outline
            regeneration, Script, Slides) renders for its active state, so
            this single change applies everywhere at once - no per-consumer
            styling needed or added. */}
        {!isStarting && (
          <Button variant="destructive" size="sm" onClick={cancel} disabled={isCancelling}>
            Cancel
          </Button>
        )}
      </div>
    );
  }

  // Fix2B (D46): a protective hold is neither an active generation (no spinner, no Cancel), nor a failure, nor a success. The reservation is NOT settled.
  if (job?.status === "operator_hold") {
    return (
      <div role="status" data-generation-held="true" className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm">
        <IconAlertTriangle aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
        <div className="flex flex-col gap-1">
          <p className="font-semibold text-foreground">Generation held for review</p>
          <p className="text-muted-foreground">
            We couldn&apos;t safely finalize this generation. Your credits remain reserved while the issue is reviewed. No additional credits have been charged.
          </p>
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="flex items-start gap-2 rounded-md border border-danger/30 bg-danger/10 px-3 py-2 text-sm text-danger">
        <IconAlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
        <span>{error}</span>
      </div>
    );
  }

  // Design decision 9: after a paid real-provider generation succeeds,
  // show the reserve -> charge -> release outcome in one compact result -
  // "Generation complete / N credits charged / M credits released /
  // Balance: B credits" - rather than rendering nothing (the bug this
  // closes). `reservedCredits` comes from lastQuote (the quote that was
  // actually confirmed into this job, held by useGeneration.ts since
  // confirmQuote() clears the editable `quote` back to null); it may be
  // unavailable for a job started via the older start()-without-a-held-
  // quote path from before this quote was captured, in which case the
  // "released" line is simply omitted rather than showing a wrong number.
  if (succeeded && job) {
    const reservedCredits = lastQuote && lastQuote.id === job.quoteId ? lastQuote.estimatedCredits : undefined;
    const actualCredits = job.actualCreditsUsed;
    const releasedCredits =
      reservedCredits != null && actualCredits != null ? reservedCredits - actualCredits : undefined;
    // `data` being present never guarantees `.balance` is - a caller/mock
    // whose fetch response doesn't exactly match the real backend's
    // `{ balance: {...} }` shape (billing.controller.ts's
    // `res.json({ balance })`) can leave `.balance` undefined without
    // `data` itself being undefined (e.g. ResearchPanel/StrategyPanel's
    // test fetch stubs, which predate this component reading the balance
    // at all and fall through to a generic `{}` response for any URL they
    // don't explicitly handle). Missing/incomplete balance data should
    // just mean "omit the Balance line," never a crash - same defensive
    // optional-chain-all-the-way-through already used by
    // OutlineRegenerateDialog.tsx for this exact hook.
    const availableBalance = balanceQuery.data?.balance?.availableCredits;

    return (
      <div className="flex flex-col gap-1 rounded-md border border-success/30 bg-success/10 px-3 py-2 text-sm text-success">
        <div className="flex items-center gap-2">
          <Badge variant="success">Generation complete</Badge>
        </div>
        {/* Tailwind's preflight resets ul/ol to margin:0;padding:0;list-style:none,
            so restoring `list-disc` alone has no left padding to draw its
            (default outside-positioned) marker glyphs into - they rendered
            almost flush with the container's own edge. `pl-5` is the
            standard Tailwind list-indent utility that carves out that
            space; `ml-1` alone (a margin on the whole box) didn't. */}
        <ul className="list-disc pl-5 text-sm text-foreground">
          {reservedCredits != null && <li>{reservedCredits} credits reserved</li>}
          {actualCredits != null && <li>{actualCredits} credits charged</li>}
          {releasedCredits != null && releasedCredits > 0 && <li>{releasedCredits} credits released</li>}
          {availableBalance != null && <li>Balance: {availableBalance} credits</li>}
        </ul>
      </div>
    );
  }

  return null;
}
