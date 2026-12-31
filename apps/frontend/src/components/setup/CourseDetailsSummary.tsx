import { isArchivedCourse } from "@/components/intake/completedIntakeModel";
import { useId, useState } from "react";
import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { Badge } from "@/components/ui/badge";
import { buttonVariants } from "@/components/ui/button";
import { IconChevronDown, IconChevronUp, IconClock, IconFileText, IconLayers, IconMonitor, IconPackage, IconSliders } from "@/components/icons";
import { STATUS_LABEL, STATUS_VARIANT } from "@/components/dashboard/dashboardData";
import { formatLanguage } from "@/components/intake/IntakeReview";
import { ExpandableText } from "@/components/setup/ExpandableText";
import { buildCourseSummary, type CourseSummaryModel, type SummaryRow, type SummaryValue } from "@/lib/courseSummary";
import { cn } from "@/lib/utils";
import type { CourseDetail } from "@ai-course-builder/shared";

const CARD = "relative min-w-0 rounded-xl border border-border bg-surface p-5 sm:p-6";

function NotProvided() {
  return <span className="text-[14px] text-muted-foreground">Not provided</span>;
}

function ValueView({ value }: { value: SummaryValue | null }) {
  if (value === null) return <NotProvided />;
  if (value.kind === "list") {
    return (
      <ul className="flex list-disc flex-col gap-1 pl-5 text-[16px] leading-relaxed marker:text-muted-foreground">
        {value.items.map((item, index) => (
          <li key={`${index}-${item}`} className="break-words">
            {item}
          </li>
        ))}
      </ul>
    );
  }
  if (value.kind === "flag") return <span className="text-[16px]">{value.label}</span>;
  return <ExpandableText text={value.text} className="text-[16px] leading-relaxed" />;
}

function Row({ row }: { row: SummaryRow }) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <dt className="text-[14px] font-medium text-muted-foreground">{row.label}</dt>
      <dd className="min-w-0">
        <ValueView value={row.value} />
      </dd>
    </div>
  );
}

/** Looks a row up by key in the summary model; the model is the single source for what Setup shows. */
function rowOf(summary: CourseSummaryModel, key: string): SummaryRow | undefined {
  for (const group of summary.groups) {
    const found = group.rows.find((row) => row.key === key);
    if (found) return found;
  }
  return undefined;
}

function textOf(row: SummaryRow | undefined): string | null {
  const value = row?.value;
  return value && value.kind === "text" ? value.text : null;
}

function itemsOf(row: SummaryRow | undefined): string[] {
  const value = row?.value;
  return value && value.kind === "list" ? value.items : [];
}

/** A secondary section: closed by default, a real button with aria-expanded/aria-controls, content stays in the document. */
function Details({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  return (
    <div className="border-t border-border pt-2">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((value) => !value)}
        className="flex min-h-11 w-full items-center justify-between gap-3 rounded-md text-left text-[16px] font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1"
      >
        <span>
          {label}
          {hint && <span className="sr-only"> {hint}</span>}
        </span>
        {open ? (
          <IconChevronUp aria-hidden="true" className="h-5 w-5 shrink-0 text-muted-foreground" />
        ) : (
          <IconChevronDown aria-hidden="true" className="h-5 w-5 shrink-0 text-muted-foreground" />
        )}
      </button>
      <div id={panelId} hidden={!open} className="pt-3 [&[hidden]]:hidden">
        {children}
      </div>
    </div>
  );
}

function Meta({ icon, label, children }: { icon: ReactNode; label: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 items-start gap-3">
      <span aria-hidden="true" className="mt-0.5 shrink-0 text-accent">
        {icon}
      </span>
      <div className="flex min-w-0 flex-col">
        <dt className="text-[14px] text-muted-foreground">{label}</dt>
        <dd className="min-w-0 break-words text-[16px] font-medium leading-snug">{children}</dd>
      </div>
    </div>
  );
}

/** The plain text of a metadata row, or "Not provided". */
function MetaText({ row, format }: { row: SummaryRow | undefined; format?: (text: string) => string }) {
  const text = textOf(row);
  return text === null ? <span className="font-normal text-muted-foreground">Not provided</span> : <>{format ? format(text) : text}</>;
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/**
 * Setup > Course details. Everything shown comes from `CourseDetail` (see lib/courseSummary.ts); this component makes no
 * request. Laid out as an editorial summary: a course hero, the audience and goals, and two compact cards (teaching
 * approach, research preferences). Every field the page always showed is still here - on the surface or inside a
 * disclosure - and the one primary action still goes to the existing intake route.
 */
export function CourseDetailsSummary({ course }: { course: CourseDetail }) {
  const summary = buildCourseSummary(course);
  const ids = useId();
  const audienceGroup = summary.groups.find((group) => group.key === "audience");
  const teachingGroup = summary.groups.find((group) => group.key === "teaching");
  const researchGroup = summary.groups.find((group) => group.key === "research");

  const formatRow = rowOf(summary, "format");
  const customPlatform = rowOf(summary, "destinationPlatformOther");
  const outcomes = itemsOf(rowOf(summary, "learningOutcomes"));
  const audienceText = textOf(rowOf(summary, "targetAudience"));

  const styleRow = rowOf(summary, "teachingStyle");
  const styleText = textOf(styleRow);
  const teachingDetails = (teachingGroup?.rows ?? []).filter((row) => row.key !== "teachingStyle");
  const teachingExtras = teachingDetails.filter((row) => row.value !== null).map((row) => row.label.toLowerCase());

  const researchRow = rowOf(summary, "includeMarketResearch");
  const researchDetails = (researchGroup?.rows ?? []).filter((row) => row.key !== "includeMarketResearch");
  const competitors = itemsOf(rowOf(summary, "knownCompetitors"));
  const { links, notes } = summary.legacyReferences;
  const researchExtras: string[] = [];
  if (competitors.length > 0) researchExtras.push(plural(competitors.length, "known competitor", "known competitors"));
  if (links.length > 0) researchExtras.push(plural(links.length, "reference link", "reference links"));
  if (notes !== null) researchExtras.push("reference notes");

  return (
    <div className="flex flex-col gap-6">
      {/* Course summary */}
      <section aria-label="Course summary" className={cn(CARD, "flex flex-col gap-6 overflow-hidden bg-hero-gradient sm:p-8")}>
        <svg aria-hidden="true" focusable="false" viewBox="0 0 160 160" className="pointer-events-none absolute -right-8 -top-8 h-40 w-40 text-accent opacity-25" fill="none" stroke="currentColor" strokeWidth="1.5">
          <circle cx="80" cy="80" r="30" />
          <circle cx="80" cy="80" r="55" />
          <circle cx="80" cy="80" r="80" />
        </svg>
        <div className="relative flex flex-col gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant={STATUS_VARIANT[course.status]} className="text-[13px]">
              {STATUS_LABEL[course.status]}
            </Badge>
            <Badge variant={summary.intakeComplete ? "approved" : "pending"} className="text-[13px]">
              {summary.intakeComplete ? "Intake complete" : "Intake in progress"}
            </Badge>
          </div>
          <h2 className="break-words text-[30px] font-semibold leading-tight tracking-tight sm:text-[34px]">{summary.title}</h2>
          {summary.description && <ExpandableText text={summary.description} className="text-[16px] leading-relaxed text-foreground-secondary" />}
        </div>
        <dl className="relative grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Meta icon={<IconClock className="h-5 w-5" />} label="Target duration">
            <MetaText row={rowOf(summary, "estimatedLengthHours")} />
          </Meta>
          <Meta icon={<IconFileText className="h-5 w-5" />} label="Language">
            <MetaText row={rowOf(summary, "language")} format={formatLanguage} />
          </Meta>
          <Meta icon={<IconSliders className="h-5 w-5" />} label="Expertise level">
            <MetaText row={rowOf(summary, "audienceExpertiseLevel")} />
          </Meta>
          <Meta icon={<IconMonitor className="h-5 w-5" />} label="Destination platform">
            <MetaText row={rowOf(summary, "destinationPlatform")} />
          </Meta>
          {customPlatform && (
            <Meta icon={<IconPackage className="h-5 w-5" />} label="Custom platform">
              <MetaText row={customPlatform} />
            </Meta>
          )}
          {textOf(formatRow) !== null && (
            <Meta icon={<IconLayers className="h-5 w-5" />} label="Course format">
              <MetaText row={formatRow} />
            </Meta>
          )}
        </dl>
        <div className="relative flex flex-col gap-3">
          {summary.intakeComplete && isArchivedCourse(course) ? (
            <Link to={`/app/courses/${course.id}`} className={cn(buttonVariants({ size: "lg", variant: "outline" }), "w-full gap-2 sm:w-auto sm:self-start")}>
              Restore this course to edit it
            </Link>
          ) : (
            <Link to={`/app/courses/${course.id}/intake`} className={cn(buttonVariants({ size: "lg" }), "w-full gap-2 sm:w-auto sm:self-start")}>
              {summary.intakeComplete ? "Edit course details" : "Continue setup"}
            </Link>
          )}
          {!summary.intakeComplete && <p className="text-[14px] text-muted-foreground">Finish the intake to unlock Brief, Research, Strategy and Outline.</p>}
        </div>
      </section>

      {/* Audience & goals */}
      <section aria-labelledby={`${ids}-audience`} className={cn(CARD, "flex flex-col gap-5")}>
        <h3 id={`${ids}-audience`} className="text-[22px] font-semibold leading-snug">
          {audienceGroup?.title ?? "Audience & goals"}
        </h3>
        <div className="flex flex-col gap-1">
          <h4 className="text-[14px] font-medium text-muted-foreground">Target audience</h4>
          {audienceText !== null ? <ExpandableText text={audienceText} className="text-[16px] leading-relaxed" /> : <NotProvided />}
        </div>
        <div className="flex flex-col gap-3">
          <h4 className="text-[14px] font-medium text-muted-foreground">Learning outcomes</h4>
          {outcomes.length > 0 ? (
            <ol className="flex list-none flex-col gap-3">
              {outcomes.map((outcome, index) => (
                <li key={`${index}-${outcome}`} className="flex min-w-0 items-start gap-3">
                  <span aria-hidden="true" className="mt-1 w-7 shrink-0 text-[14px] font-medium tabular-nums text-muted-foreground">
                    {String(index + 1).padStart(2, "0")}
                  </span>
                  <span className="min-w-0 whitespace-pre-wrap break-words text-[16px] leading-relaxed">{outcome}</span>
                </li>
              ))}
            </ol>
          ) : (
            <NotProvided />
          )}
        </div>
        <Details label="Commercial goal">
          <ValueView value={rowOf(summary, "commercialGoal")?.value ?? null} />
        </Details>
      </section>

      <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
        {/* Teaching approach */}
        <section aria-labelledby={`${ids}-teaching`} className={cn(CARD, "flex flex-col gap-4")}>
          <h3 id={`${ids}-teaching`} className="text-[22px] font-semibold leading-snug">
            {teachingGroup?.title ?? "Teaching approach"}
          </h3>
          <div className="flex flex-col gap-1">
            <p className="text-[14px] font-medium text-muted-foreground">Teaching style</p>
            {styleText !== null ? <ExpandableText text={styleText} className="text-[20px] font-medium leading-snug" /> : <NotProvided />}
          </div>
          <p className="text-[14px] leading-relaxed text-muted-foreground">
            {teachingExtras.length > 0 ? `Also added: ${teachingExtras.join(", ")}.` : "No constraints, prohibited content or additional instructions added."}
          </p>
          <Details label="View details" hint="for teaching approach">
            <dl className="flex flex-col gap-4">
              {teachingDetails.map((row) => (
                <Row key={row.key} row={row} />
              ))}
            </dl>
          </Details>
        </section>

        {/* Research preferences */}
        <section aria-labelledby={`${ids}-research`} className={cn(CARD, "flex flex-col gap-4")}>
          <h3 id={`${ids}-research`} className="text-[22px] font-semibold leading-snug">
            {researchGroup?.title ?? "Research preferences"}
          </h3>
          <p className="text-[14px] leading-relaxed text-muted-foreground">These are saved preferences. This page does not start research.</p>
          <dl>{researchRow && <Row row={researchRow} />}</dl>
          <p className="text-[14px] leading-relaxed text-muted-foreground">
            {researchExtras.length > 0 ? `Also saved: ${researchExtras.join(", ")}.` : "No known competitors, reference links or notes saved."}
          </p>
          <Details label="View details" hint="for research preferences">
            <dl className="flex flex-col gap-4">
              {researchDetails.map((row) => (
                <Row key={row.key} row={row} />
              ))}
            </dl>
          </Details>
        </section>
      </div>
    </div>
  );
}
