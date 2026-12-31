import { useRef } from "react";
import { IconCheckCircle, IconAlertTriangle } from "@/components/icons";
import { cn } from "@/lib/utils";
import { useBriefVersions, useCurrentCanonicalBrief } from "@/hooks/useCanonicalBrief";
import { useCanonicalBriefFreshness, type FreshnessRefresh } from "@/hooks/useCanonicalBriefFreshness";
import { describeBriefFreshness, type FreshnessAdvisory } from "@/lib/canonicalBriefFreshness";
import { confirmedBriefNote, displayNumberOf } from "./brief/briefDisplayNumber";
import { useResearchRuns } from "@/hooks/useResearch";
import { useStrategyVersions } from "@/hooks/useStrategy";
import { useCurrentOutlineVersion } from "@/hooks/useOutline";
import type { CanonicalBriefFreshness, CourseDetail } from "@ai-course-builder/shared";

export type StageState = "done" | "active" | "attention" | "not_started";

export type StageKey = "setup" | "brief" | "research" | "strategy" | "outline" | "script";

export interface StageInfo {
  key: StageKey;
  label: string;
  state: StageState;
  /** Detailed, human-readable status - safe to show inside the stage's own content. */
  note: string;
  /** Short status for the compact stage nav (never a long backend-y sentence). */
  compactStatus: string;
  /**
   * UX-3C.5A.5A: the data this stage's status is derived from could not be loaded (and no earlier copy exists). The
   * `state` is then NOT a fact - it reads `not_started` only so nothing is treated as done - and the UI must show the
   * stage as unavailable, never as "not started" or "locked because unapproved".
   */
  unavailable: boolean;
  /**
   * UX-3C.5A.6: a small ADVISORY label from the backend's Brief freshness ("Needs review", "Updating", "Status unverified"). It never changes
   * `state`, the compact status, readiness or navigation: it is shown beside them.
   */
  advisory?: FreshnessAdvisory | null;
}

export interface WorkspaceStages {
  stages: StageInfo[];
  /** True while any of the underlying stage queries is still loading for the first time. */
  isLoading: boolean;
  /** True when at least one stage query failed without any earlier data, i.e. some stage status is unavailable. */
  isUnavailable: boolean;
  /** The Brief's advisory freshness (the one shared query the Overview and the Brief panel also read). */
  freshness: { data: CanonicalBriefFreshness | undefined; isPending: boolean; isError: boolean; refresh: FreshnessRefresh };
  /** Re-requests exactly the failed stage queries. */
  retry: () => void;
  /** True while a retry of a failed query is running. */
  isRetrying: boolean;
}

/**
 * Derives every stage's status straight from persisted backend data (the
 * course's own intake fields, plus the same TanStack Query hooks the panels
 * below use), rather than keeping a second frontend-only "workflow state" -
 * per the explicit instruction to reflect persisted backend status only.
 */
export function useWorkspaceStages(course: CourseDetail): WorkspaceStages {
  const briefQuery = useCurrentCanonicalBrief(course.id);
  const researchQuery = useResearchRuns(course.id);
  const strategyQuery = useStrategyVersions(course.id);
  const outlineQuery = useCurrentOutlineVersion(course.id);
  // Advisory only, and only once an intake exists to compare with. A failure here never marks a stage unavailable.
  const freshnessQuery = useCanonicalBriefFreshness(course.id, course.intakeCompletedAt !== null);

  const brief = briefQuery.data?.canonicalBrief ?? null;
  // UX-3C.5C/5D (D-N4): the CONFIRMED Brief stays authoritative while a replacement draft exists. The latest version alone cannot tell, so the history is consulted; if it
  // can't be read, the stage falls back to the latest-version behavior (never to a guess).
  const historyQuery = useBriefVersions(course.id);
  const history = historyQuery.data?.history ?? null;
  const confirmedSummary = history?.versions.find((v) => v.id === history.currentConfirmedId) ?? null;
  const runs = researchQuery.data?.runs ?? [];
  const latestRun = runs[0];
  const versions = strategyQuery.data?.versions ?? [];
  const latestVersion = versions[0];
  const currentOutline = outlineQuery.data?.outline ?? null;

  // A query that failed WITHOUT data has told us nothing. A failed background refresh that still holds data keeps showing
  // that data (it was authoritative when loaded).
  const briefFailed = briefQuery.isError && briefQuery.data === undefined;
  const researchFailed = researchQuery.isError && researchQuery.data === undefined;
  const strategyFailed = strategyQuery.isError && strategyQuery.data === undefined;
  const outlineFailed = outlineQuery.isError && outlineQuery.data === undefined;
  // A stage whose own data loaded can still depend on an earlier stage's failed data ("Ready to start" needs the previous
  // stage to be known), so unavailability propagates down the chain only where the stage has no data of its own.
  const strategyUnavailable = strategyFailed || (!latestVersion && briefFailed);
  const outlineUnavailable = outlineFailed || (!currentOutline && strategyUnavailable);
  const scriptsUnavailable = outlineUnavailable;

  const setupState: StageState = course.intakeCompletedAt ? "done" : "active";

  let briefState: StageState = "not_started";
  let briefNote = "Not started";
  if (brief && confirmedSummary && confirmedSummary.id !== brief.id && brief.status !== "approved" && brief.status !== "waived") {
    briefState = "done";
    // R5.FIX6 (B): the USER-FACING number from the history, never the persisted `version`.
    briefNote = confirmedBriefNote(displayNumberOf(history, confirmedSummary.id), true);
  } else if (brief) {
    if (brief.status === "approved" || brief.status === "waived") {
      briefState = "done";
      // R5.FIX6 (B): same number as the Overview and the Brief page; without it (history unavailable / not listing this version) the note carries no number.
      briefNote = confirmedBriefNote(displayNumberOf(history, brief.id), false);
    } else {
      const unresolved =
        brief.recommendationDecisions.some((d) => d.action === "pending") ||
        brief.clarificationQuestions.some((q) => q.status === "pending");
      briefState = unresolved ? "attention" : "active";
      briefNote = unresolved ? "Needs your review" : "Ready to confirm";
    }
  } else if (course.intakeCompletedAt) {
    briefState = "active";
    briefNote = "Ready to start";
  }

  let researchState: StageState = "not_started";
  let researchNote = "Optional - not started";
  if (latestRun) {
    researchState = latestRun.status === "stale" ? "attention" : "done";
    researchNote =
      latestRun.status === "stale" ? "Superseded by a newer brief" : `Run v${latestRun.version} complete`;
  }

  let strategyState: StageState = "not_started";
  let strategyNote = "Not started";
  if (latestVersion) {
    if (latestVersion.approvalStatus === "approved") {
      strategyState = "done";
      strategyNote = "Approved";
    } else if (latestVersion.approvalStatus === "stale") {
      strategyState = "attention";
      strategyNote = "Stale - not outline-ready";
    } else if (latestVersion.approvalStatus === "waived") {
      strategyState = "done";
      strategyNote = "Waived - outline-ready";
    } else {
      strategyState = "active";
      strategyNote = "Awaiting approval";
    }
  } else if (briefState === "done") {
    strategyState = "active";
    strategyNote = "Ready to start";
  }

  let outlineState: StageState = "not_started";
  let outlineNote = "Not started";
  if (currentOutline) {
    if (currentOutline.status === "approved") {
      outlineState = "done";
      outlineNote = "Approved";
    } else if (currentOutline.status === "stale") {
      outlineState = "attention";
      outlineNote = "Stale - not script-ready";
    } else if (currentOutline.status === "waived") {
      outlineState = "done";
      outlineNote = "Waived - script-ready";
    } else {
      outlineState = "active";
      outlineNote = "Awaiting approval";
    }
  } else if (strategyState === "done") {
    outlineState = "active";
    outlineNote = "Ready to start";
  }

  // Scripts unlock once the current outline is approved or its staleness
  // is waived - the same "script-ready" condition outlineState already
  // reaches "done" for above, and the same condition
  // LessonWorkspacePage.tsx checks before it will render a lesson's script
  // editor. This intentionally does not try to summarize every lesson's
  // own script status here (that would mean fetching every lesson's
  // script just to render the course-level stage nav) - ScriptsPanel does
  // that richer per-lesson accounting once this stage is actually open.
  let scriptsState: StageState = "not_started";
  let scriptsNote = "Locked until the outline is approved";
  if (outlineState === "done") {
    scriptsState = "active";
    scriptsNote = "Ready - generate scripts per lesson";
  }

  const freshnessView = describeBriefFreshness(
    { data: freshnessQuery.data, isPending: freshnessQuery.isPending, isError: freshnessQuery.isError },
    { archived: course.status === "archived", canRerun: false },
  );
  const briefAdvisory = freshnessView.kind === "notice" ? freshnessView.advisory : null;

  const stages: StageInfo[] = ([
    {
      key: "setup",
      label: "Setup",
      state: setupState,
      note: course.intakeCompletedAt ? "Complete" : "In progress",
      compactStatus: course.intakeCompletedAt ? "Complete" : "In progress",
      unavailable: false,
    },
    {
      key: "brief",
      label: "Brief",
      state: briefState,
      note: briefNote,
      compactStatus: compactStatusFor(briefState, { done: "Confirmed", notStarted: "Not started" }),
      unavailable: briefFailed,
      advisory: briefFailed ? null : briefAdvisory,
    },
    {
      key: "research",
      label: "Research",
      state: researchState,
      note: researchNote,
      compactStatus: compactStatusFor(researchState, { done: "Complete", notStarted: "Optional" }),
      unavailable: researchFailed,
    },
    {
      key: "strategy",
      label: "Strategy",
      state: strategyState,
      note: strategyNote,
      compactStatus: compactStatusFor(strategyState, { done: "Approved", notStarted: "Not started" }),
      unavailable: strategyUnavailable,
    },
    {
      key: "outline",
      label: "Outline",
      state: outlineState,
      note: outlineNote,
      compactStatus: compactStatusFor(outlineState, { done: "Approved", notStarted: "Not started" }),
      unavailable: outlineUnavailable,
    },
    {
      key: "script",
      label: "Scripts",
      state: scriptsState,
      note: scriptsNote,
      compactStatus: compactStatusFor(scriptsState, { done: "Approved", notStarted: "Locked" }),
      unavailable: scriptsUnavailable,
    },
  ] as StageInfo[]).map((stage) =>
    stage.unavailable
      ? {
          ...stage,
          state: "not_started" as const,
          note: "Couldn't load this status. Try again.",
          compactStatus: "Unavailable",
        }
      : stage,
  );

  const failedQueries: Array<{ refetch: () => unknown; isFetching: boolean }> = [];
  if (briefFailed) failedQueries.push(briefQuery);
  if (researchFailed) failedQueries.push(researchQuery);
  if (strategyFailed) failedQueries.push(strategyQuery);
  if (outlineFailed) failedQueries.push(outlineQuery);

  return {
    stages,
    isLoading:
      briefQuery.isLoading || researchQuery.isLoading || strategyQuery.isLoading || outlineQuery.isLoading,
    isUnavailable: stages.some((stage) => stage.unavailable),
    retry: () => {
      for (const query of failedQueries) void query.refetch();
    },
    freshness: { data: freshnessQuery.data, isPending: freshnessQuery.isPending, isError: freshnessQuery.isError, refresh: freshnessQuery.refresh },
    isRetrying: failedQueries.some((query) => query.isFetching),
  };
}

/**
 * Maps a stage's state to a short, compact label for the stage nav - never
 * a long backend-y sentence (those live in each stage's own `note`, shown
 * inside that stage's content instead).
 */
function compactStatusFor(
  state: StageState,
  labels: { done: string; notStarted: string },
): string {
  switch (state) {
    case "done":
      return labels.done;
    case "attention":
      return "Needs attention";
    case "active":
      return "Ready";
    case "not_started":
      return labels.notStarted;
  }
}

const STATE_STYLES: Record<StageState, string> = {
  done: "border-success/40 bg-success/10 text-success",
  active: "border-primary/40 bg-primary/10 text-primary",
  attention: "border-warning/40 bg-warning/10 text-warning",
  not_started: "border-border bg-muted/40 text-muted-foreground",
};

interface StageProgressProps {
  stages: StageInfo[];
  activeKey: StageKey;
  onSelect: (key: StageKey) => void;
}

/**
 * Clickable stage navigation, styled as a horizontal tab/segmented-control
 * row. No Tabs primitive exists yet in components/ui, so this builds a
 * minimal accessible tablist directly: role="tablist"/"tab", aria-selected,
 * and left/right arrow-key roving focus, matching the existing
 * button/badge visual language (rounded pill, border + tint per state).
 */
export function StageProgress({ stages, activeKey, onSelect }: StageProgressProps) {
  const tabRefs = useRef<Record<string, HTMLButtonElement | null>>({});

  function focusAndSelect(key: StageKey) {
    onSelect(key);
    tabRefs.current[key]?.focus();
  }

  function handleKeyDown(event: React.KeyboardEvent<HTMLButtonElement>, index: number) {
    if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
    event.preventDefault();
    const direction = event.key === "ArrowRight" ? 1 : -1;
    const nextIndex = (index + direction + stages.length) % stages.length;
    focusAndSelect(stages[nextIndex].key);
  }

  return (
    <div role="tablist" aria-label="Course workspace stage" className="flex flex-wrap gap-2">
      {stages.map((stage, i) => {
        const isActive = stage.key === activeKey;
        return (
          <button
            key={stage.key}
            ref={(el) => {
              tabRefs.current[stage.key] = el;
            }}
            type="button"
            role="tab"
            id={`stage-tab-${stage.key}`}
            aria-selected={isActive}
            aria-controls={`stage-panel-${stage.key}`}
            aria-label={`${stage.label} stage: ${stage.compactStatus}${stage.advisory ? `, ${stage.advisory.toLowerCase()}` : ""}`}
            tabIndex={isActive ? 0 : -1}
            onClick={() => onSelect(stage.key)}
            onKeyDown={(event) => handleKeyDown(event, i)}
            className={cn(
              "flex items-center gap-2 rounded-full border px-3 py-1.5 text-xs font-medium transition-colors",
              "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary",
              STATE_STYLES[stage.state],
              isActive ? "ring-2 ring-primary" : "hover:bg-muted/60",
            )}
          >
            {stage.state === "done" ? (
              <IconCheckCircle className="h-3.5 w-3.5" aria-hidden="true" />
            ) : stage.state === "attention" ? (
              <IconAlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />
            ) : (
              <span
                aria-hidden="true"
                className="flex h-3.5 w-3.5 items-center justify-center rounded-full border border-current text-[9px]"
              >
                {i + 1}
              </span>
            )}
            <span>{stage.label}</span>
            <span className="font-normal text-current/70">- {stage.compactStatus}</span>
            {stage.advisory && (
              <span data-testid={`stage-advisory-${stage.key}`} className="rounded-full border border-current/30 px-1.5 text-[10px] font-medium">
                {stage.advisory}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}
