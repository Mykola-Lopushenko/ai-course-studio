import { useCallback, useMemo, useRef, useState } from "react";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { IconAlertTriangle, IconCheckCircle, IconLayers } from "@/components/icons";
import { SlidePlanPreview } from "@/components/workspace/SlidePlanPreview";
import { SlidePlanRenderSection } from "@/components/workspace/SlidePlanRenderSection";
import { SlidePlanGenerationSection } from "@/components/workspace/SlidePlanGenerationSection";
import { useScriptVersions } from "@/hooks/useScripts";
import {
  useApproveSlidePlan,
  useCreateDevSlidePlan,
  useSlidePlan,
  useSlidePlans,
  useSubmitSlidePlanDecision,
} from "@/hooks/useSlidePlans";
import {
  DecisionRequestIds,
  REVIEW_STATUS_LABEL,
  SOURCE_TYPE_LABEL,
  VALIDATION_STATE_LABEL,
  approvalBlockers,
  decisionBlockReason,
  describeSlidePlanError,
  isPlanApproved,
  staleReasonsText,
  type SlidePlanDetail,
  type SlidePlanSummary,
} from "@/lib/slide-plans";
import type { SlidePlanReviewItemReadModel } from "@ai-course-builder/shared";

/**
 * Slide Plan v2 - DEVELOPMENT PREVIEW. Lets a developer exercise the whole backend workflow from the Lesson
 * Workspace: create a mock test plan, read it, review each flagged item, and approve the plan. It is deliberately
 * separate from (and does not touch) the v1 Slides panel.
 *
 * The backend is authoritative for everything that matters. The client only (a) hides/disables controls it already
 * knows will be refused, (b) never auto-approves, and (c) shows the server's answer, including its 409 messages.
 */

// The create control is a developer tool. It is compiled out of production builds (import.meta.env.DEV is false there)
// and, even when shown, the backend refuses it unless it runs outside production with SLIDE_PLAN_DEV_FIXTURES=true.
// Evaluated per render (not at import) so the flag is read from the live build configuration.
const showDevFixtureControl = (): boolean => import.meta.env.DEV === true;

type Notice = { kind: "success" | "error"; text: string } | null;

function NoticeLine({ notice }: { notice: Notice }) {
  if (!notice) return null;
  return (
    <p
      role={notice.kind === "error" ? "alert" : "status"}
      className={`text-sm ${notice.kind === "error" ? "text-danger" : "text-success"}`}
    >
      {notice.text}
    </p>
  );
}

const resolutionVariant = (r: string) =>
  r === "approved" ? "success" : r === "rejected" ? "danger" : r === "stale" ? "warning" : "muted";

const validationVariant = (s: string) =>
  s === "PASS" ? "success" : s === "FAIL" ? "danger" : "warning";

function PlanBadges({
  plan,
  isApprovedPointer,
}: {
  plan: SlidePlanSummary;
  isApprovedPointer: boolean;
}) {
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <Badge variant={plan.reviewStatus === "APPROVED" ? "success" : "muted"}>
        {REVIEW_STATUS_LABEL[plan.reviewStatus] ?? plan.reviewStatus}
      </Badge>
      <Badge variant="muted">{SOURCE_TYPE_LABEL[plan.sourceType] ?? plan.sourceType}</Badge>
      {plan.staleness.isStale && <Badge variant="warning">Stale</Badge>}
      {isApprovedPointer && <Badge variant="success">Lesson's approved plan</Badge>}
    </div>
  );
}

function ReviewItemCard({
  item,
  diagnostics,
  disabledReason,
  busy,
  onDecide,
}: {
  item: SlidePlanReviewItemReadModel;
  diagnostics: SlidePlanDetail["diagnostics"]["items"];
  disabledReason: string | null;
  busy: boolean;
  onDecide: (item: SlidePlanReviewItemReadModel, decision: "approved" | "rejected") => void;
}) {
  const related = diagnostics.filter(
    (d) =>
      d.state !== "PASS" &&
      d.slideId === item.slideId &&
      (d.elementId === null ||
        item.elementIds.includes(d.elementId) ||
        item.relationIds.includes(d.elementId)),
  );
  const locked = disabledReason !== null || busy;
  return (
    <li
      className="flex flex-col gap-2 rounded-md border border-border p-3"
      data-review-item-id={item.id}
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-mono text-xs text-muted-foreground">{item.id}</span>
        <Badge variant="muted">{item.category}</Badge>
        <Badge
          variant={
            item.severity === "high" ? "danger" : item.severity === "medium" ? "warning" : "muted"
          }
        >
          {item.severity} risk
        </Badge>
        <Badge variant={resolutionVariant(item.resolution)}>{item.resolution}</Badge>
      </div>
      <p className="text-sm">{item.reason}</p>
      <p className="text-xs text-muted-foreground">
        Slide <span className="font-mono">{item.slideId}</span>
        {item.elementIds.length > 0 && (
          <>
            , elements <span className="font-mono">{item.elementIds.join(", ")}</span>
          </>
        )}
        {item.relationIds.length > 0 && (
          <>
            , relations <span className="font-mono">{item.relationIds.join(", ")}</span>
          </>
        )}
      </p>
      {item.visibleContent && (
        <p className="rounded-md bg-muted/40 px-2 py-1 text-sm">{item.visibleContent}</p>
      )}
      {item.sourceQuotes.length > 0 && (
        <ul className="space-y-1">
          {item.sourceQuotes.map((s, i) => (
            <li key={i} className="border-l-2 border-border pl-2 text-xs text-muted-foreground">
              <span className="font-mono">section {s.sectionId}</span>
              <q className="ml-1 italic">{s.quote}</q>
            </li>
          ))}
        </ul>
      )}
      <p className="text-xs text-muted-foreground">Suggested action: {item.suggestedAction}</p>
      {item.signals.length > 0 && (
        <p className="text-xs text-muted-foreground">Signals: {item.signals.join(", ")}</p>
      )}
      {related.length > 0 && (
        <ul className="space-y-0.5 text-xs text-muted-foreground">
          {related.map((d, i) => (
            <li key={i}>
              Diagnostic ({d.state}, {d.check}): {d.message}
            </li>
          ))}
        </ul>
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          variant="outline"
          aria-label={`Approve review item ${item.id}`}
          disabled={locked || item.resolution === "approved"}
          onClick={() => onDecide(item, "approved")}
        >
          Approve item
        </Button>
        <Button
          size="sm"
          variant="outline"
          aria-label={`Reject review item ${item.id}`}
          disabled={locked || item.resolution === "rejected"}
          onClick={() => onDecide(item, "rejected")}
        >
          Reject item
        </Button>
      </div>
    </li>
  );
}

function Diagnostics({ detail }: { detail: SlidePlanDetail }) {
  const { items, warnings } = detail.diagnostics;
  const failures = items.filter((i) => i.state === "FAIL");
  const inconclusive = items.filter((i) => i.state === "INCONCLUSIVE");
  const needsReview = items.filter((i) => i.state === "NEEDS_HUMAN_REVIEW");
  const passes = items.filter((i) => i.state === "PASS");
  const group = (title: string, list: typeof items, className: string) =>
    list.length > 0 && (
      <div>
        <p className={`text-xs font-semibold uppercase tracking-wide ${className}`}>
          {title} ({list.length})
        </p>
        <ul className="mt-1 space-y-1 text-xs">
          {list.map((d, i) => (
            <li key={i}>
              <span className="font-mono">{d.check}</span>
              {d.slideId && <span className="text-muted-foreground"> · slide {d.slideId}</span>}
              {d.elementId && <span className="text-muted-foreground"> · {d.elementId}</span>}:{" "}
              {d.message}
            </li>
          ))}
        </ul>
      </div>
    );
  return (
    <div className="flex flex-col gap-3">
      <p className="text-sm">
        Validation:{" "}
        <Badge variant={validationVariant(detail.plan.validationState)}>
          {VALIDATION_STATE_LABEL[detail.plan.validationState]}
        </Badge>
      </p>
      {group("Errors", failures, "text-danger")}
      {group("Inconclusive", inconclusive, "text-warning")}
      {group("Human review required", needsReview, "text-warning")}
      {warnings.length > 0 && (
        <div>
          <p className="text-xs font-semibold uppercase tracking-wide text-warning">
            Warnings ({warnings.length})
          </p>
          <ul className="mt-1 space-y-1 text-xs">
            {warnings.map((w, i) => (
              <li key={i}>
                <span className="font-mono">{w.check}</span>
                {w.slideId && (
                  <span className="text-muted-foreground"> · slide {w.slideId}</span>
                )}: {w.message}
              </li>
            ))}
          </ul>
        </div>
      )}
      {passes.length > 0 && (
        <details className="text-xs text-muted-foreground">
          <summary className="cursor-pointer">{passes.length} passed checks</summary>
          <ul className="mt-1 space-y-0.5">
            {passes.map((d, i) => (
              <li key={i}>
                <span className="font-mono">{d.check}</span>
                {d.slideId && ` · slide ${d.slideId}`}: {d.message}
              </li>
            ))}
          </ul>
        </details>
      )}
      {items.length === 0 &&
        warnings.length === 0 &&
        detail.contentIssues.includes("diagnostics") === false && (
          <p className="text-xs text-muted-foreground">
            The backend stored no diagnostics for this plan.
          </p>
        )}
    </div>
  );
}

function SlidePlanDetailView({
  courseId,
  lessonId,
  detail,
}: {
  courseId: string;
  lessonId: string;
  detail: SlidePlanDetail;
}) {
  const decisionMut = useSubmitSlidePlanDecision(courseId, lessonId);
  const approveMut = useApproveSlidePlan(courseId, lessonId);
  const requestIds = useRef(new DecisionRequestIds());
  const inFlight = useRef(false);
  const [decisionNotice, setDecisionNotice] = useState<Notice>(null);
  const [approvalNotice, setApprovalNotice] = useState<Notice>(null);

  const planId = detail.plan.id;
  const busy = decisionMut.isPending || approveMut.isPending;
  const blockReason = decisionBlockReason(detail);
  const blockers = approvalBlockers(detail);
  const approved = isPlanApproved(detail);
  const isPointerTarget = detail.approvedPointer.planId === planId;
  const approveDisabled = busy || blockers.length > 0 || (approved && isPointerTarget);

  function decide(item: SlidePlanReviewItemReadModel, decision: "approved" | "rejected") {
    if (inFlight.current) return;
    inFlight.current = true;
    const key = DecisionRequestIds.key(planId, item.id, item.fingerprint, decision);
    // Same logical action (same payload) => same id on retry, so the server replays instead of recording twice.
    const clientRequestId = requestIds.current.acquire(key);
    setDecisionNotice(null);
    decisionMut.mutate(
      { planId, reviewItemId: item.id, fingerprint: item.fingerprint, decision, clientRequestId },
      {
        onSuccess: (out) => {
          requestIds.current.release(key);
          setDecisionNotice({
            kind: "success",
            text: `${out.replayed ? "Decision already recorded" : "Decision recorded"}: item ${item.id} ${decision}. This does not approve the plan.`,
          });
        },
        onError: (err) =>
          setDecisionNotice({ kind: "error", text: describeSlidePlanError(err, "decision") }),
        onSettled: () => {
          inFlight.current = false;
        },
      },
    );
  }

  function approvePlan() {
    if (inFlight.current) return;
    inFlight.current = true;
    setApprovalNotice(null);
    approveMut.mutate(planId, {
      onSuccess: (out) =>
        setApprovalNotice({
          kind: "success",
          text: out.alreadyApproved
            ? "This plan was already approved; nothing changed."
            : "Plan approved and set as this lesson's approved Slide Plan.",
        }),
      onError: (err) =>
        setApprovalNotice({ kind: "error", text: describeSlidePlanError(err, "approve") }),
      onSettled: () => {
        inFlight.current = false;
      },
    });
  }

  const pointer = detail.approvedPointer;
  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h4 className="text-base font-semibold">Viewing version {detail.plan.version}</h4>
          <PlanBadges plan={detail.plan} isApprovedPointer={isPointerTarget} />
        </div>
        <p className="text-xs text-muted-foreground">
          Viewing or selecting a version never approves it.{" "}
          {pointer.state === "NONE" && "This lesson has no approved Slide Plan yet."}
          {pointer.state === "CURRENT" &&
            (isPointerTarget
              ? "This version is the lesson's approved Slide Plan."
              : "The lesson's approved Slide Plan is a different version.")}
          {pointer.state === "INVALID" &&
            "The lesson's approved-plan pointer is invalid and needs attention."}
        </p>
        {detail.plan.staleness.isStale && (
          <p className="flex items-start gap-1.5 text-sm text-warning">
            <IconAlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            Stale: {staleReasonsText(detail.plan.staleness.reasons)}. A stale plan cannot be
            reviewed or approved.
          </p>
        )}
      </div>

      {detail.contentIssues.length > 0 && (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-md border border-danger/50 bg-danger/5 px-3 py-2.5 text-sm text-danger"
        >
          <IconAlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <p>
            Content integrity warning: the stored {detail.contentIssues.join(" and ")} for this plan
            could not be read as valid Slide Plan v2 data. What is shown below is incomplete, an
            empty list does not mean an empty plan, and review and approval are disabled.
          </p>
        </div>
      )}

      <section aria-labelledby="sp-slides" className="flex flex-col gap-2">
        <h4 id="sp-slides" className="text-sm font-semibold">
          Slides ({detail.contentIssues.includes("slides") ? "unavailable" : detail.slides.length})
        </h4>
        {detail.contentIssues.includes("slides") ? (
          <p className="text-sm text-muted-foreground">
            Slide content is unavailable for this version.
          </p>
        ) : (
          <SlidePlanPreview slides={detail.slides} />
        )}
      </section>

      <section aria-labelledby="sp-diagnostics" className="flex flex-col gap-2">
        <h4 id="sp-diagnostics" className="text-sm font-semibold">
          Validation diagnostics
        </h4>
        <Diagnostics detail={detail} />
      </section>

      <section aria-labelledby="sp-review" className="flex flex-col gap-2">
        <h4 id="sp-review" className="text-sm font-semibold">
          Review items ({detail.reviewItems.length})
        </h4>
        <p className="text-xs text-muted-foreground">
          Item decisions record your verdict on one flagged item. They are separate from approving
          the whole plan.
        </p>
        {blockReason && <p className="text-sm text-muted-foreground">{blockReason}</p>}
        {detail.reviewItems.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            This plan has no items that need human review.
          </p>
        ) : (
          <ul className="space-y-3">
            {detail.reviewItems.map((item) => (
              <ReviewItemCard
                key={item.id}
                item={item}
                diagnostics={detail.diagnostics.items}
                disabledReason={blockReason}
                busy={busy}
                onDecide={decide}
              />
            ))}
          </ul>
        )}
        <NoticeLine notice={decisionNotice} />
      </section>

      <section
        aria-labelledby="sp-approval"
        className="flex flex-col gap-2 rounded-md border border-border p-3"
      >
        <h4 id="sp-approval" className="text-sm font-semibold">
          Plan approval
        </h4>
        <p className="text-xs text-muted-foreground">
          Approving the plan is a separate, deliberate step. A passing validation or resolved review
          items do not approve anything by themselves; the server makes the final decision.
        </p>
        {approved && isPointerTarget ? (
          <p className="flex items-center gap-1.5 text-sm text-success">
            <IconCheckCircle className="h-4 w-4" /> This plan is approved.
          </p>
        ) : (
          blockers.length > 0 && (
            <ul className="list-disc space-y-0.5 pl-5 text-xs text-muted-foreground">
              {blockers.map((b) => (
                <li key={b}>{b}</li>
              ))}
            </ul>
          )
        )}
        <div>
          <Button disabled={approveDisabled} onClick={approvePlan}>
            {approveMut.isPending ? "Approving…" : "Approve this plan"}
          </Button>
        </div>
        <NoticeLine notice={approvalNotice} />
      </section>

      <SlidePlanRenderSection courseId={courseId} lessonId={lessonId} planId={planId} />
    </div>
  );
}

/**
 * A4-M1. Keyed by course AND lesson: switching lessons remounts the whole panel, so no generation job, held quote, selected plan or notice
 * of one lesson can ever be shown (or acted on) under another. Every server read inside is lesson-scoped as well.
 */
export function LessonSlidePlanV2Panel({
  courseId,
  lessonId,
}: {
  courseId: string;
  lessonId: string;
}) {
  return <LessonSlidePlanV2PanelBody key={`${courseId}:${lessonId}`} courseId={courseId} lessonId={lessonId} />;
}

function LessonSlidePlanV2PanelBody({
  courseId,
  lessonId,
}: {
  courseId: string;
  lessonId: string;
}) {
  const scriptsQuery = useScriptVersions(courseId, lessonId);
  const plansQuery = useSlidePlans(courseId, lessonId);
  const createMut = useCreateDevSlidePlan(courseId, lessonId);
  const [userSelectedId, setUserSelectedId] = useState<string | null>(null);
  const [createNotice, setCreateNotice] = useState<Notice>(null);
  const createInFlight = useRef(false);

  const versions = useMemo(() => plansQuery.data?.versions ?? [], [plansQuery.data]);
  // The backend lists newest first; that order decides the default.
  const selectedId =
    userSelectedId && versions.some((v) => v.id === userSelectedId)
      ? userSelectedId
      : (versions[0]?.id ?? null);
  const detailQuery = useSlidePlan(courseId, lessonId, selectedId ?? undefined);
  const refetchPlans = useCallback(() => plansQuery.refetch(), [plansQuery.refetch]);
  const selectGeneratedPlan = useCallback((planId: string) => setUserSelectedId(planId), []);

  const approvedScriptId = scriptsQuery.data?.approvedVersionId ?? null;
  const approvedScript = approvedScriptId
    ? (scriptsQuery.data?.versions.find((v) => v.id === approvedScriptId) ?? null)
    : null;
  const scriptReady =
    approvedScript != null &&
    (approvedScript.status === "approved" || approvedScript.status === "waived");
  const scriptsKnown = !scriptsQuery.isLoading && !scriptsQuery.isError;

  function createTestPlan() {
    if (createInFlight.current) return;
    createInFlight.current = true;
    setCreateNotice(null);
    createMut.mutate(undefined, {
      onSuccess: (out) => {
        setUserSelectedId(out.plan.id);
        setCreateNotice({
          kind: "success",
          text: `Created test plan version ${out.plan.version}. It is unapproved and needs review.`,
        });
      },
      onError: (err) =>
        setCreateNotice({ kind: "error", text: describeSlidePlanError(err, "create") }),
      onSettled: () => {
        createInFlight.current = false;
      },
    });
  }

  const pointer = plansQuery.data?.approvedPointer;

  return (
    <Card className="border-dashed border-warning/60">
      <CardHeader>
        <div className="flex flex-wrap items-center gap-2">
          <IconLayers className="h-5 w-5" />
          <CardTitle>Slide Plan v2 (development preview)</CardTitle>
          <Badge variant="warning">Dev preview</Badge>
        </div>
        <CardDescription>
          Experimental, source-grounded slide plans for testing review and approval. This is
          separate from the Slides panel: nothing here changes the v1 slide deck, and no rendering
          happens.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-5">
        {showDevFixtureControl() && (
          <div className="flex flex-col gap-2 rounded-md border border-border bg-muted/30 p-3">
            <p className="text-sm font-medium">Development-only mock fixture</p>
            <p className="text-xs text-muted-foreground">
              Builds a deterministic mock plan from this lesson's approved script. It is not AI
              generation, uses no credits and calls no paid provider. The server only allows it
              outside production when explicitly enabled.
            </p>
            {scriptsKnown && !scriptReady && (
              <p className="text-xs text-muted-foreground">
                Approve the script first: a plan is built from it.
              </p>
            )}
            <div>
              <Button
                variant="outline"
                onClick={createTestPlan}
                disabled={createMut.isPending || (scriptsKnown && !scriptReady)}
              >
                {createMut.isPending ? "Creating…" : "Create test slide plan (dev mock)"}
              </Button>
            </div>
            <NoticeLine notice={createNotice} />
          </div>
        )}

        <SlidePlanGenerationSection
          courseId={courseId}
          lessonId={lessonId}
          versions={versions}
          refetchPlans={refetchPlans}
          scriptsKnown={scriptsKnown}
          scriptReady={scriptReady}
          onPlanGenerated={selectGeneratedPlan}
        />

        {plansQuery.isLoading ? (
          <Skeleton className="h-24 w-full" />
        ) : plansQuery.isError ? (
          <p role="alert" className="text-sm text-danger">
            {describeSlidePlanError(plansQuery.error, "load")}
          </p>
        ) : versions.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            No Slide Plan v2 versions exist for this lesson yet.
          </p>
        ) : (
          <>
            <nav aria-label="Slide plan versions" className="flex flex-col gap-2">
              <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                Versions
              </p>
              <ul className="flex flex-wrap gap-2">
                {versions.map((v) => {
                  const selected = v.id === selectedId;
                  return (
                    <li key={v.id}>
                      <button
                        type="button"
                        aria-pressed={selected}
                        aria-label={`Select version ${v.version}`}
                        onClick={() => setUserSelectedId(v.id)}
                        className={`flex flex-col items-start gap-1 rounded-md border px-3 py-2 text-left text-sm ${
                          selected ? "border-primary bg-primary/5" : "border-border hover:bg-muted"
                        }`}
                      >
                        <span className="font-medium">
                          v{v.version}
                          {selected && (
                            <span className="ml-1 text-xs font-normal text-muted-foreground">
                              (selected)
                            </span>
                          )}
                        </span>
                        <PlanBadges plan={v} isApprovedPointer={pointer?.planId === v.id} />
                      </button>
                    </li>
                  );
                })}
              </ul>
              {pointer?.state === "INVALID" && (
                <p className="text-xs text-warning">
                  The lesson's approved-plan pointer is invalid: {pointer.reason}
                </p>
              )}
            </nav>

            {detailQuery.isLoading ? (
              <Skeleton className="h-40 w-full" />
            ) : detailQuery.isError ? (
              <p role="alert" className="text-sm text-danger">
                {describeSlidePlanError(detailQuery.error, "load")}
              </p>
            ) : detailQuery.data ? (
              <SlidePlanDetailView
                key={detailQuery.data.plan.id}
                courseId={courseId}
                lessonId={lessonId}
                detail={detailQuery.data}
              />
            ) : null}
          </>
        )}
      </CardContent>
    </Card>
  );
}
