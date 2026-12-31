import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { SLIDE_PLAN_GENERATION_STAGE, type GenerationJob, type PublicUser } from "@ai-course-builder/shared";
import { apiFetch } from "@/lib/api-client";
import { ME_QUERY_KEY } from "@/lib/auth-context";
import { Button } from "@/components/ui/button";
import { IconAlertTriangle } from "@/components/icons";
import { GenerationJobStatus } from "@/components/workspace/GenerationJobStatus";
import { generationJobKey, useStartGeneration } from "@/hooks/useGeneration";
import { useWorkspaceBalance } from "@/hooks/useBilling";
import { slidePlanActiveJobKey, useActiveSlidePlanJob } from "@/hooks/useSlidePlans";
import {
  describeSlidePlanGenerationFailure,
  findPlanForJob,
  forgetSlidePlanJob,
  recallSlidePlanJob,
  rememberSlidePlanJob,
  type SlidePlanGenerationFailure,
  type SlidePlanSummary,
} from "@/lib/slide-plans";

/**
 * A4-M1. The normal, user-facing way to generate a Slide Plan v2: quote -> explicit consent -> job -> status / cancel -> the exact plan the job
 * produced. It reuses the existing generation machinery as-is (useStartGeneration, GenerationJobStatus with its destructive Cancel, the workspace
 * balance) and adds no billing, consent or polling mechanism of its own.
 *
 * What the browser does NOT decide: eligibility (the backend refuses a lesson without an approved, plannable script), the price (the quote's
 * server-provided `estimatedCredits`), availability (the backend's 503 gate), whether a job may be cancelled, or which plan a job produced.
 * Every one of those is the server's answer, shown as given.
 *
 * Safety properties kept here:
 *  - a job is created only from a quote the user explicitly confirmed; every (re)generation requests a NEW quote;
 *  - nothing is ever retried or regenerated automatically (failure, cancellation, refresh, navigation and a 503 all leave the user at an
 *    idle, recoverable screen with the Generate button under their control);
 *  - the produced plan is found ONLY by `generationJobId`, never by recency, version number or script version;
 *  - state is scoped to one course + lesson (the parent keys this component by both) and every server read is lesson-scoped.
 */

/** Bounded re-reads of the plan list when a succeeded job's plan is not listed yet (a new job is never started to find it). */
const MAX_BIND_ATTEMPTS = 4;
const BIND_RETRY_MS = 750;
const QUOTE_CLOCK_TICK_MS = 5000;

type Terminal = "succeeded" | "failed" | "failed_validation" | "cancelled";
const isTerminal = (s: string | undefined): s is Terminal =>
  s === "succeeded" || s === "failed" || s === "failed_validation" || s === "cancelled";

export function SlidePlanGenerationSection({
  courseId,
  lessonId,
  versions,
  refetchPlans,
  scriptsKnown,
  scriptReady,
  onPlanGenerated,
}: {
  courseId: string;
  lessonId: string;
  /** This lesson's listed plan versions (never another lesson's). */
  versions: readonly SlidePlanSummary[];
  refetchPlans: () => Promise<{ data?: { versions: readonly SlidePlanSummary[] } }>;
  scriptsKnown: boolean;
  scriptReady: boolean;
  /** Called with the id of the plan the succeeded job produced (matched by `generationJobId`). */
  onPlanGenerated: (planId: string) => void;
}) {
  const queryClient = useQueryClient();
  // The signed-in user scopes the recovery hint (see recallSlidePlanJob). Without a known user there is simply no hint.
  const userId = queryClient.getQueryData<PublicUser | null>(ME_QUERY_KEY)?.id ?? null;
  const userIdRef = useRef(userId);
  userIdRef.current = userId;
  const aliveRef = useRef(true);
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);
  const [pendingBindJobId, setPendingBindJobId] = useState<string | null>(null);
  const [bindAttempts, setBindAttempts] = useState(0);
  const [boundVersion, setBoundVersion] = useState<number | null>(null);
  const [failure, setFailure] = useState<SlidePlanGenerationFailure | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const generation = useStartGeneration(courseId, SLIDE_PLAN_GENERATION_STAGE, {
    // Only a slide-plan job of THIS course can have produced a plan here (a stray or remembered job of another stage is ignored).
    onSucceeded: (done) => {
      if (done.courseId === courseId && done.stage === SLIDE_PLAN_GENERATION_STAGE) setPendingBindJobId(done.id);
    },
  });
  const active = useActiveSlidePlanJob(courseId, lessonId);
  const activeJob = active.data?.job ?? null;
  const { quote } = generation;
  // The followed job, only while it really is a slide-plan job of this course; anything else is treated as "no job" (and dropped below).
  const job =
    generation.job && generation.job.courseId === courseId && generation.job.stage === SLIDE_PLAN_GENERATION_STAGE ? generation.job : undefined;
  const balance = useWorkspaceBalance(Boolean(quote));

  // Always-current handles for effects that must not re-run on every render.
  const genRef = useRef(generation);
  genRef.current = generation;
  const refetchPlansRef = useRef(refetchPlans);
  refetchPlansRef.current = refetchPlans;
  const adoptedRef = useRef(new Set<string>());
  const terminalHandledRef = useRef(new Set<string>());
  const handledFailureRef = useRef<unknown>(null);
  const phaseRef = useRef<"quote" | "start">("quote");
  const quoteInFlight = useRef(false);
  const confirmInFlight = useRef(false);
  const hintCheckedRef = useRef(false);

  // 1) Recover the lesson's active job from the SERVER (survives reload and navigation). Each job id is adopted at most once.
  useEffect(() => {
    if (!activeJob) return;
    if (activeJob.courseId !== courseId || activeJob.stage !== SLIDE_PLAN_GENERATION_STAGE) return;
    if (activeJob.status !== "queued" && activeJob.status !== "running") return;
    const g = genRef.current;
    if (g.isStarting || g.isPolling || g.jobId === activeJob.id || g.job?.id === activeJob.id) return;
    if (adoptedRef.current.has(activeJob.id)) return;
    adoptedRef.current.add(activeJob.id);
    g.clearQuote();
    g.adoptJob(activeJob.id);
  }, [activeJob?.id, activeJob?.status, activeJob?.courseId, activeJob?.stage, courseId]);

  // 2) Terminal-state race: if the server shows no active job, a job this browser started may have finished in the meantime. The remembered id
  //    is a ONE-SHOT hint (consumed here) that is never followed blindly: the wire job does not name its lesson, so a job is accepted only if it
  //    is a SUCCEEDED slide-plan job of this course AND a plan listed for THIS lesson carries its id. A running job, a failed or cancelled job, a
  //    job of another lesson or account, an unreadable job and a job whose plan is not listed are all dropped (never adopted, shown or cancellable).
  useEffect(() => {
    if (hintCheckedRef.current || !active.isSuccess) return;
    hintCheckedRef.current = true;
    const uid = userIdRef.current;
    if (activeJob || !uid) return;
    const g = genRef.current;
    if (g.job || g.jobId || g.isStarting) return;
    const hint = recallSlidePlanJob(uid, courseId, lessonId);
    if (!hint) return;
    forgetSlidePlanJob(uid, courseId, lessonId);
    void (async () => {
      try {
        const { job: hinted } = await queryClient.fetchQuery({
          queryKey: generationJobKey(hint),
          queryFn: () => apiFetch<{ job: GenerationJob }>(`/api/generation/jobs/${hint}`),
          staleTime: 0,
        });
        if (!aliveRef.current) return;
        if (hinted.id !== hint || hinted.courseId !== courseId || hinted.stage !== SLIDE_PLAN_GENERATION_STAGE || hinted.status !== "succeeded") return;
        const listed = await refetchPlansRef.current();
        if (!aliveRef.current) return;
        if (!findPlanForJob(listed.data?.versions ?? [], hinted.id)) return;
        if (genRef.current.job || genRef.current.jobId || genRef.current.isStarting) return;
        adoptedRef.current.add(hinted.id);
        genRef.current.adoptJob(hinted.id);
      } catch {
        /* an unusable hint is simply dropped */
      }
    })();
  }, [active.isSuccess, activeJob, courseId, lessonId, queryClient]);

  // A job adopted from a hint must really be a slide-plan job of THIS course; otherwise drop it.
  const followedJob = generation.job;
  useEffect(() => {
    if (!followedJob) return;
    if (followedJob.courseId !== courseId || followedJob.stage !== SLIDE_PLAN_GENERATION_STAGE) {
      genRef.current.reset();
    }
  }, [followedJob?.id, followedJob?.courseId, followedJob?.stage, courseId, lessonId]);

  // 3) Keep the recovery hint in step with the job, and settle everything once when a job reaches a terminal state.
  useEffect(() => {
    if (!job || job.courseId !== courseId || job.stage !== SLIDE_PLAN_GENERATION_STAGE) return;
    const uid = userIdRef.current;
    if (job.status === "queued" || job.status === "running") {
      if (uid) rememberSlidePlanJob(uid, courseId, lessonId, job.id);
      return;
    }
    if (!isTerminal(job.status) || terminalHandledRef.current.has(job.id)) return;
    terminalHandledRef.current.add(job.id);
    if (uid) forgetSlidePlanJob(uid, courseId, lessonId);
    void queryClient.invalidateQueries({ queryKey: slidePlanActiveJobKey(courseId, lessonId) });
    void refetchPlansRef.current();
  }, [job?.id, job?.status, job?.courseId, job?.stage, courseId, lessonId, queryClient]);

  // 4) Exact result binding (bounded): select the plan whose generationJobId is the succeeded job's id.
  useEffect(() => {
    if (!pendingBindJobId) return;
    const plan = findPlanForJob(versions, pendingBindJobId);
    if (plan) {
      onPlanGenerated(plan.id);
      setBoundVersion(plan.version);
      setPendingBindJobId(null);
      setBindAttempts(0);
      return;
    }
    if (bindAttempts >= MAX_BIND_ATTEMPTS) return;
    const timer = setTimeout(
      () => {
        setBindAttempts((n) => n + 1);
        void refetchPlansRef.current();
      },
      bindAttempts === 0 ? 0 : BIND_RETRY_MS,
    );
    return () => clearTimeout(timer);
  }, [pendingBindJobId, versions, bindAttempts, onPlanGenerated]);

  // 5) React once to each structured quote/start failure. Nothing here ever starts a job.
  const startFailure = generation.startFailure;
  useEffect(() => {
    if (!startFailure || handledFailureRef.current === startFailure) return;
    handledFailureRef.current = startFailure;
    const described = describeSlidePlanGenerationFailure(startFailure, phaseRef.current);
    setFailure(described);
    if (described.discardsQuote) genRef.current.clearQuote();
    // ACTIVE_JOB_EXISTS, or an unknown outcome of the create request: ask the server what is running, then show that job (step 1). If the
    // conflicting job already finished, refresh the list and leave the user at an idle, recoverable screen. Never submit again.
    const uncertainStart = described.kind === "network" && phaseRef.current === "start";
    if (described.kind === "active-job" || uncertainStart) {
      void active.refetch().then(async (r) => {
        if (r.data?.job) return;
        await refetchPlansRef.current();
        if (described.kind === "active-job")
          setFailure({
            kind: "other",
            message: "The generation that was running for this lesson has just finished. The version list was refreshed; generate again if you need a new one.",
            discardsQuote: false,
          });
      });
    }
  }, [startFailure]);

  // Quote expiry is server-authoritative; this clock only disables a button that would certainly be refused.
  useEffect(() => {
    if (!quote) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), QUOTE_CLOCK_TICK_MS);
    return () => clearInterval(t);
  }, [quote?.id]);

  const quoteExpired = quote != null && new Date(quote.expiresAt).getTime() <= now;
  // `awaitingJob`: a job id is already being followed but its first status has not arrived yet; a second generation must not be offered in that gap.
  const awaitingJob = generation.jobId != null && !generation.job;
  const busy = generation.isQuoting || generation.isStarting || generation.isPolling || awaitingJob;
  const serverBlocking =
    activeJob != null && activeJob.status !== "queued" && activeJob.status !== "running" && !isTerminal(activeJob.status);
  const jobFailed = job?.status === "failed" || job?.status === "failed_validation";
  const jobCancelled = job?.status === "cancelled";
  const showStatus = generation.isStarting || generation.isPolling || job?.status === "succeeded" || jobFailed;
  const scriptBlocked = scriptsKnown && !scriptReady;
  const canGenerate = !busy && !quote && !serverBlocking && !active.isLoading && !scriptBlocked;

  async function onGenerate() {
    if (quoteInFlight.current || !canGenerate) return;
    quoteInFlight.current = true;
    try {
      if (generation.job) generation.reset(); // a finished attempt never carries over: this is a brand-new quote
      setFailure(null);
      setBoundVersion(null);
      setPendingBindJobId(null);
      setBindAttempts(0);
      phaseRef.current = "quote";
      await generation.requestQuote({ lessonId });
    } finally {
      quoteInFlight.current = false;
    }
  }

  async function onConfirm() {
    if (confirmInFlight.current || !quote) return;
    if (quoteExpired) {
      generation.clearQuote();
      setFailure(describeSlidePlanGenerationFailure({ status: 400, code: "INVALID_QUOTE" }, "start"));
      return;
    }
    confirmInFlight.current = true;
    try {
      setFailure(null);
      phaseRef.current = "start";
      await generation.confirmQuote();
    } finally {
      confirmInFlight.current = false;
    }
  }

  const available = balance.data?.balance?.availableCredits;
  const insufficient = typeof available === "number" && quote != null && available < quote.estimatedCredits;
  const hasPlans = versions.length > 0;
  // GenerationJobStatus also prints the hook's raw `error`; here only a FAILED JOB's own (fixed, generic) message may show through. Start
  // failures are shown below from their structured code instead.
  const statusGeneration = { ...generation, error: jobFailed ? generation.error : null };

  return (
    <section aria-labelledby="sp-generate" className="flex flex-col gap-3 rounded-md border border-border p-3">
      <h4 id="sp-generate" className="text-sm font-semibold">
        {hasPlans ? "Generate a new slide plan version" : "Generate a slide plan"}
      </h4>
      <p className="text-xs text-muted-foreground">
        An AI-drafted, source-grounded slide plan is built from this lesson's approved script. You see the maximum credit cost and confirm it before anything
        starts. Generating again always creates a new version with a new quote; your existing versions and the lesson's approved plan are not changed, and
        nothing is approved automatically.
      </p>

      {showStatus && <GenerationJobStatus generation={statusGeneration} />}

      {jobCancelled && !busy && (
        <p role="status" className="text-sm text-muted-foreground">
          This generation was cancelled. You can generate again at any time; that needs a new quote.
        </p>
      )}

      {serverBlocking && activeJob && (
        <p role="status" className="text-sm text-muted-foreground">
          A slide plan for this lesson is still being finalized on the server ({activeJob.status.replace(/_/g, " ")}). You can start a new one when it
          finishes.
        </p>
      )}

      {pendingBindJobId && bindAttempts < MAX_BIND_ATTEMPTS && (
        <p role="status" className="text-sm text-muted-foreground">
          Opening the generated plan…
        </p>
      )}
      {pendingBindJobId && bindAttempts >= MAX_BIND_ATTEMPTS && (
        <div className="flex flex-col gap-2">
          <p role="status" className="text-sm text-muted-foreground">
            The generation finished, but its plan is not in the version list yet. Nothing was lost and nothing else was started.
          </p>
          <div>
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                setBindAttempts(0);
                void refetchPlans();
              }}
            >
              Check again
            </Button>
          </div>
        </div>
      )}
      {boundVersion != null && !pendingBindJobId && (
        <p role="status" className="text-sm text-success">
          Version {boundVersion} is ready for review below. It is not approved.
        </p>
      )}

      {quote && (
        <div className="flex flex-col gap-2 rounded-md border border-border bg-muted/40 p-3 text-sm" aria-label="Generation quote">
          <div className="flex items-center justify-between">
            <span className="text-muted-foreground">Estimated maximum</span>
            <span className="font-medium">{quote.estimatedCredits} credits</span>
          </div>
          <p className="text-xs text-muted-foreground">
            {quote.estimatedCredits} credits will be reserved when you confirm. The final charge may be lower, and unused credits are released back to your
            balance. A generation that fails or is cancelled is not charged.
          </p>
          <div className="flex items-center justify-between">
            <span className="text-muted-foreground">Your available balance</span>
            <span className="font-medium">
              {balance.isLoading ? "..." : available != null ? `${available} credits` : "Unknown"}
            </span>
          </div>
          {insufficient && (
            <div className="flex items-start gap-2 rounded-md border border-warning/30 bg-warning/10 px-3 py-2 text-warning">
              <IconAlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>This would exceed your available credit balance. You can still try; the generation will not start if credits are insufficient.</span>
            </div>
          )}
          {quoteExpired && (
            <p role="status" className="text-warning">
              This quote has expired. Request a new quote to continue.
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            <Button onClick={() => void onConfirm()} disabled={generation.isStarting || quoteExpired}>
              {generation.isStarting ? "Starting..." : "Confirm and generate"}
            </Button>
            <Button variant="outline" onClick={() => generation.clearQuote()} disabled={generation.isStarting}>
              Not now
            </Button>
          </div>
        </div>
      )}

      {failure && (
        <div
          role={failure.kind === "unavailable" ? "status" : "alert"}
          data-failure-kind={failure.kind}
          className="flex items-start gap-2 rounded-md border border-danger/30 bg-danger/10 px-3 py-2 text-sm text-danger"
        >
          <IconAlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>{failure.message}</span>
        </div>
      )}

      {active.isError && !activeJob && (
        <p role="status" className="text-xs text-muted-foreground">
          Couldn't check whether a generation is already running for this lesson. If one is, starting another will be refused.
        </p>
      )}

      {!quote && !busy && !serverBlocking && (
        <div className="flex flex-col gap-2">
          {scriptBlocked && (
            <p className="text-xs text-muted-foreground">Approve this lesson's script to generate a slide plan from it.</p>
          )}
          <div>
            <Button onClick={() => void onGenerate()} disabled={!canGenerate}>
              {hasPlans ? "Regenerate slide plan" : "Generate slide plan"}
            </Button>
          </div>
        </div>
      )}
      {generation.isQuoting && (
        <p role="status" className="text-sm text-muted-foreground">
          Getting a quote...
        </p>
      )}
    </section>
  );
}
