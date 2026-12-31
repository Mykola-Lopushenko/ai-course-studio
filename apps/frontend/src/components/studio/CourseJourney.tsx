import { Link } from "react-router-dom";
import type { CourseDetail } from "@ai-course-builder/shared";
import { IconCheckCircle } from "@/components/icons";
import { Skeleton } from "@/components/ui/skeleton";
import { useBriefVersionDetail, useBriefVersions } from "@/hooks/useCanonicalBrief";
import { buildBriefModel } from "@/components/workspace/brief/briefModel";
import { ordinal } from "@/components/workspace/brief/outcomesModel";
import type { StageInfo } from "@/components/workspace/StageProgress";
import { coursePath, type StudioSection } from "@/lib/courseStages";
import { cn } from "@/lib/utils";

/**
 * UX-3C.5C/5D. The Overview's two editorial regions, built only from authoritative data that already exists (stage states and the current CONFIRMED Brief). No percentages, no
 * invented progress, no guessed next step: a stage whose status could not be read says so.
 */

const TONE: Record<StageInfo["state"], string> = {
  done: "border-success bg-success text-success-foreground",
  active: "border-primary bg-primary text-primary-foreground",
  attention: "border-warning bg-warning text-warning-foreground",
  not_started: "border-border-control bg-transparent text-foreground-secondary",
};

/** A connected, vertical lifecycle. The label and note carry the meaning; the marker's color is never the only signal. */
export function CourseJourney({ course, stages }: { course: CourseDetail; stages: StageInfo[] }) {
  return (
    <section aria-labelledby="journey-heading" className="flex min-w-0 flex-col gap-4">
      <div>
        <p className="text-xs font-medium uppercase tracking-[0.14em] text-foreground-secondary">Where you are</p>
        <h2 id="journey-heading" className="text-2xl font-semibold tracking-tight">
          Course <span className="text-foreground-secondary">journey</span>
        </h2>
      </div>
      <ol className="flex flex-col">
        {stages.map((stage, index) => {
          const last = index === stages.length - 1;
          const section: StudioSection = stage.key;
          return (
            <li key={stage.key} className="relative grid grid-cols-[2rem_minmax(0,1fr)] gap-x-4 pb-5 last:pb-0">
              {!last && <span aria-hidden className="absolute left-4 top-8 h-[calc(100%-2rem)] w-px -translate-x-1/2 bg-border" />}
              <span
                aria-hidden
                className={cn("z-[1] flex h-8 w-8 items-center justify-center rounded-full border text-xs font-semibold", stage.unavailable ? "border-border-control text-foreground-secondary" : TONE[stage.state])}
              >
                {stage.state === "done" && !stage.unavailable ? <IconCheckCircle className="h-4 w-4" /> : index + 1}
              </span>
              <div className="min-w-0 pt-0.5">
                <Link
                  to={coursePath(course.id, section)}
                  className="inline-block rounded-sm text-base font-medium hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1"
                >
                  {stage.label}
                </Link>
                <p className="text-sm text-foreground-secondary">
                  {stage.unavailable ? "Status couldn't be loaded" : stage.note}
                  {stage.advisory ? ` · ${stage.advisory}` : ""}
                </p>
              </div>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

/**
 * The CONFIRMED Brief's preview: authoritative content, with a separate draft indicator when a replacement draft is waiting. If the history or the version can't be read,
 * nothing is invented: the region simply isn't shown.
 */
export function BriefPreview({ course }: { course: CourseDetail }) {
  const history = useBriefVersions(course.id);
  const h = history.data?.history ?? null;
  const confirmed = h?.versions.find((v) => v.id === h.currentConfirmedId) ?? null;
  const draft = h?.versions.find((v) => v.id === h.activeDraftId) ?? null;
  const detail = useBriefVersionDetail(course.id, confirmed?.id ?? null);
  const model = buildBriefModel(detail.data?.canonicalBrief.contentJson);

  if (history.isLoading || (confirmed && detail.isLoading)) return <Skeleton className="h-40 w-full" />;
  if (!h || (!confirmed && !draft)) return null;

  const briefHref = coursePath(course.id, "brief");
  const outcomes = model.outcomes?.filter((o): o is string => typeof o === "string") ?? [];

  return (
    <section aria-labelledby="brief-preview-heading" className="flex min-w-0 flex-col gap-4">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div>
          <p className="text-xs font-medium uppercase tracking-[0.14em] text-foreground-secondary">{confirmed ? `Confirmed brief · v${confirmed.displayNumber}` : "Brief"}</p>
          <h2 id="brief-preview-heading" className="text-2xl font-semibold tracking-tight">
            Your course <span className="text-foreground-secondary">brief</span>
          </h2>
        </div>
        <Link to={briefHref} className="text-sm font-medium underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
          {confirmed ? "Open the brief" : "Review the brief"}
        </Link>
      </div>

      {draft && (
        <p className="rounded-md border border-border bg-muted/40 px-3 py-2 text-sm" data-testid="overview-draft-pending">
          A draft (version {draft.displayNumber}) is waiting for your review.
          {confirmed ? ` Version ${confirmed.displayNumber} stays the confirmed brief until you confirm it.` : " Nothing is confirmed yet."}{" "}
          <Link to={briefHref} className="underline underline-offset-2">
            Review draft
          </Link>
        </p>
      )}

      {confirmed && (
        <>
          {model.vision.description && <p className="line-clamp-4 max-w-prose text-base leading-relaxed text-foreground-secondary">{model.vision.description}</p>}
          {outcomes.length > 0 && (
            <div>
              <h3 className="mb-2 text-xs font-medium uppercase tracking-[0.12em] text-foreground-secondary">Learning outcomes</h3>
              <ol className="flex flex-col gap-2">
                {outcomes.slice(0, 4).map((text, i) => (
                  <li key={i} className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 text-base">
                    <span aria-hidden className="font-mono text-sm tabular-nums text-foreground-secondary">{ordinal(i)}</span>
                    <span className="line-clamp-2 break-words [overflow-wrap:anywhere]">{text}</span>
                  </li>
                ))}
              </ol>
              {outcomes.length > 4 && <p className="mt-2 text-sm text-foreground-secondary">and {outcomes.length - 4} more</p>}
            </div>
          )}
        </>
      )}
    </section>
  );
}

/**
 * A compact attention / recovery region: ONLY stages that really need the user (an `attention` state, or a status that could not be read). Nothing is listed when everything is fine,
 * nothing is invented, and each line is a link to the place that resolves it.
 */
export function AttentionRegion({ course, stages }: { course: CourseDetail; stages: StageInfo[] }) {
  const items = stages.filter((s) => s.unavailable || s.state === "attention");
  if (items.length === 0) return null;
  return (
    <section aria-labelledby="attention-heading" className="flex min-w-0 flex-col gap-2 border-l-2 border-warning pl-4" data-testid="overview-attention">
      <h2 id="attention-heading" className="text-sm font-semibold">
        Needs your attention
      </h2>
      <ul className="flex flex-col gap-1">
        {items.map((stage) => (
          <li key={stage.key} className="text-sm text-foreground-secondary">
            <Link to={coursePath(course.id, stage.key)} className="font-medium text-foreground underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
              {stage.label}
            </Link>
            {" - "}
            {stage.unavailable ? "status couldn't be loaded" : stage.note}
          </li>
        ))}
      </ul>
    </section>
  );
}
