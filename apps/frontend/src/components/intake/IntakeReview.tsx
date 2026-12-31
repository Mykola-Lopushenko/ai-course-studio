import { useId } from "react";
import type { ReactNode } from "react";
import { isEnglishCourseLanguage, type CourseIntakeDraft } from "@ai-course-builder/shared";
import { Button } from "@/components/ui/button";
import { IconAlertTriangle, IconCheckCircle, IconClock, IconEdit, IconFileText, IconMonitor, IconSliders } from "@/components/icons";
import { Disclosure } from "./IntakeFormParts";
import { AUDIENCE_EXPERTISE_LABELS, DESTINATION_PLATFORM_LABELS, type ColumnFields } from "./intakeModel";

/** True when there is something to show: whitespace alone is not an answer. */
const present = (value: string | null | undefined): value is string => typeof value === "string" && value.trim() !== "";

/**
 * A readable name for a language code ("en" -> "English"), for DISPLAY only - the stored value is never changed.
 * Anything that is not a plain code (a name typed by the user such as "English", or a custom value) is shown as typed.
 */
export function formatLanguage(value: string): string {
  const text = value.trim();
  if (isEnglishCourseLanguage(text)) return "English"; // "en", "En", "EN", "English": always the same readable label (display only; the stored value is untouched)
  if (!/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(text)) return text;
  try {
    const name = new Intl.DisplayNames(["en"], { type: "language" }).of(text);
    return name && name.toLowerCase() !== text.toLowerCase() ? name : text;
  } catch {
    return text;
  }
}

/** An unanswered field reads as a clear gap in the brief (dashed outline), not as a value. */
const NOT_PROVIDED = <span className="inline-flex items-center rounded-md border border-dashed border-warning/60 px-2 py-0.5 text-[14px] font-normal text-foreground-secondary">Not provided</span>;

/** One section of the single summary panel: no box of its own - the panel's dividers separate the sections. */
const SECTION = "relative min-w-0 py-8 first:pt-0 last:pb-0 sm:py-10 sm:first:pt-0 sm:last:pb-0";
/** A section after the cover: its title and Edit action in a left column, its content in a right column (stacked on small screens). */
const SECTION_GRID = "md:grid md:grid-cols-[190px_minmax(0,1fr)] md:items-start md:gap-x-10";
/** Long-form text keeps a comfortable measure and line height, wraps long words and URLs, and keeps the user's own paragraphs. */
const PROSE = "max-w-[68ch] whitespace-pre-wrap break-words text-[16px] leading-[1.7]";

function EditButton({ label, children = "Edit", onClick }: { label?: string; children?: ReactNode; onClick: () => void }) {
  return (
    <Button type="button" variant="ghost" aria-label={label} onClick={onClick} className="shrink-0">
      <IconEdit aria-hidden="true" className="h-4 w-4" />
      {children}
    </Button>
  );
}

function CardHeader({ id, title, action }: { id: string; title: string; action: ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-3 md:flex-col md:justify-start md:gap-2">
      <h3 id={id} className="min-w-0 break-words text-[18px] font-semibold leading-snug tracking-tight">
        {title}
      </h3>
      {action}
    </div>
  );
}

/** A label / value pair for the detail lists. */
function Detail({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <dt className="text-[14px] text-muted-foreground">{label}</dt>
      <dd className="min-w-0 max-w-[68ch] whitespace-pre-wrap break-words text-[16px] leading-[1.7]">{children}</dd>
    </div>
  );
}

function Meta({ icon, label, value }: { icon: ReactNode; label: string; value: string | undefined }) {
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <dt className="flex items-center gap-2 text-[13px] font-medium text-muted-foreground">
        <span aria-hidden="true" className="shrink-0 text-primary [&>svg]:h-4 [&>svg]:w-4">
          {icon}
        </span>
        {label}
      </dt>
      <dd className="min-w-0 break-words text-[16px] font-medium leading-snug">{present(value) ? value : NOT_PROVIDED}</dd>
    </div>
  );
}

/**
 * Review of everything the wizard collects, laid out as ONE editorial summary panel: the course summary, the audience and goals, the
 * teaching style and research, separated by quiet dividers. Every field the wizard supports is still here - either visible or inside
 * a keyboard-operable "Additional details" / "View details" disclosure (its content stays mounted) - and every card has an
 * Edit action that jumps back to its step (the answers live in the parent, so nothing is lost). Display only: nothing here
 * changes the draft, saves, or calls anything.
 */
export function IntakeReview({
  columns,
  draft,
  onEdit,
  readiness,
}: {
  columns: ColumnFields;
  draft: CourseIntakeDraft;
  onEdit: (stepIndex: number) => void;
  /** A factual line about the ANSWERS only (are the required ones filled in?). It says nothing about the course's other stages. */
  readiness?: { complete: boolean; text: string };
}) {
  const ids = useId();
  const basics = draft.basics ?? {};
  const audience = draft.audienceAndGoals ?? {};
  const style = draft.styleAndConstraints ?? {};
  const research = draft.researchAndSources ?? {};

  const hours = columns.estimatedLengthHours;
  const length = hours ? `${hours} ${hours === 1 ? "hour" : "hours"}` : undefined;
  const platform =
    columns.destinationPlatform === "other"
      ? present(basics.destinationPlatformOther)
        ? `Other: ${basics.destinationPlatformOther}`
        : "Other"
      : columns.destinationPlatform
        ? DESTINATION_PLATFORM_LABELS[columns.destinationPlatform]
        : undefined;
  const level = audience.audienceExpertiseLevel ? AUDIENCE_EXPERTISE_LABELS[audience.audienceExpertiseLevel] : undefined;

  const outcomes = audience.learningOutcomes ?? [];

  const competitors = style.knownCompetitors ?? [];
  const styleExtras: string[] = [];
  if (present(style.constraints)) styleExtras.push("constraints");
  if (present(style.prohibitedContent)) styleExtras.push("prohibited content");
  if (competitors.length > 0) styleExtras.push(`${competitors.length} known ${competitors.length === 1 ? "competitor" : "competitors"}`);
  if (present(style.userInstructions)) styleExtras.push("additional instructions");

  const links = research.sourceLinks ?? [];
  const hasNotes = present(research.sourceNotes);

  return (
    <div className="flex flex-col gap-6">
      {readiness && (
        <p
          data-testid="review-status"
          data-complete={readiness.complete}
          className={`flex items-center gap-2.5 rounded-xl border px-4 py-3 text-[15px] font-medium leading-snug ${
            readiness.complete ? "border-success/30 bg-success/10 text-foreground" : "border-warning/40 bg-warning/10 text-foreground"
          }`}
        >
          {readiness.complete ? (
            <IconCheckCircle aria-hidden="true" className="h-5 w-5 shrink-0 text-success" />
          ) : (
            <IconAlertTriangle aria-hidden="true" className="h-5 w-5 shrink-0 text-warning" />
          )}
          {readiness.text}
        </p>
      )}
      <div className="flex flex-col divide-y divide-border-subtle">
      {/* Course summary: the cover of the review */}
      <section aria-label="Course summary" className={`${SECTION} flex flex-col gap-8`}>
        <div className="relative flex flex-col gap-4">
          <div className="flex items-start justify-between gap-4">
            <p className="text-[13px] font-semibold uppercase tracking-[0.12em] text-primary">Course summary</p>
            <EditButton onClick={() => onEdit(0)}>Edit course details</EditButton>
          </div>
          <h3 className="min-w-0 break-words text-[32px] font-semibold leading-[1.1] tracking-[-0.02em] sm:text-[42px]">{present(columns.title) ? columns.title : NOT_PROVIDED}</h3>
          {present(columns.description) && <p className={`${PROSE} text-[17px] text-foreground-secondary`}>{columns.description}</p>}
        </div>
        <dl className="relative grid grid-cols-1 gap-x-8 gap-y-6 border-t border-border-subtle pt-6 sm:grid-cols-2 lg:grid-cols-4">
          <Meta icon={<IconClock />} label="Target length" value={length} />
          <Meta icon={<IconFileText />} label="Language" value={present(columns.language) ? formatLanguage(columns.language) : undefined} />
          <Meta icon={<IconSliders />} label="Audience level" value={level} />
          <Meta icon={<IconMonitor />} label="Destination platform" value={platform} />
        </dl>
        {present(columns.format) && (
          <div className="relative">
            <Disclosure title="Additional details">
              <dl className="flex flex-col gap-4">
                <Detail label="Format">{columns.format}</Detail>
              </dl>
            </Disclosure>
          </div>
        )}
      </section>

      {/* Audience & Goals */}
      <section aria-labelledby={`${ids}-audience`} className={`${SECTION} flex flex-col gap-5 ${SECTION_GRID}`}>
        <CardHeader id={`${ids}-audience`} title="Audience & Goals" action={<EditButton label="Edit Audience & Goals" onClick={() => onEdit(1)} />} />
        <div className="flex min-w-0 flex-col gap-5">
        <div className="flex flex-col gap-1">
          <h4 className="text-[14px] font-medium text-muted-foreground">Target audience</h4>
          <p className={PROSE}>{present(columns.targetAudience) ? columns.targetAudience : NOT_PROVIDED}</p>
        </div>
        <div className="flex flex-col gap-3">
          <h4 className="text-[14px] font-medium text-muted-foreground">Learning outcomes</h4>
          {outcomes.length > 0 ? (
            <ol className="flex list-none flex-col gap-4 p-0">
              {outcomes.map((outcome, index) => (
                <li key={`${index}-${outcome}`} className="flex min-w-0 items-start gap-3">
                  <span aria-hidden="true" className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-primary/30 bg-primary/10 text-[13px] font-semibold tabular-nums text-primary">
                    {String(index + 1).padStart(2, "0")}
                  </span>
                  <span className="min-w-0 max-w-[68ch] whitespace-pre-wrap break-words text-[16px] leading-[1.7]">{outcome}</span>
                </li>
              ))}
            </ol>
          ) : (
            <p className="text-[16px]">{NOT_PROVIDED}</p>
          )}
        </div>
        {present(audience.commercialGoal) && (
          <Disclosure title="Additional details">
            <dl className="flex flex-col gap-4">
              <Detail label="Commercial goal">{audience.commercialGoal}</Detail>
            </dl>
          </Disclosure>
        )}
        </div>
      </section>

        {/* Teaching style */}
        <section aria-labelledby={`${ids}-style`} className={`${SECTION} flex flex-col gap-4 ${SECTION_GRID}`}>
          <CardHeader id={`${ids}-style`} title="Teaching style" action={<EditButton label="Edit Style & Constraints" onClick={() => onEdit(2)} />} />
          <div className="flex min-w-0 flex-col gap-5">
          <p className="min-w-0 break-words text-[20px] font-medium leading-snug">{present(style.teachingStyle) ? style.teachingStyle : NOT_PROVIDED}</p>
          <p className="text-[14px] leading-relaxed text-muted-foreground">
            {styleExtras.length > 0 ? `Also added: ${styleExtras.join(", ")}.` : "No constraints, prohibited content, competitors or instructions added."}
          </p>
          {styleExtras.length > 0 && (
            <Disclosure title="View details">
              <dl className="flex flex-col gap-4">
                {present(style.constraints) && <Detail label="Constraints">{style.constraints}</Detail>}
                {present(style.prohibitedContent) && <Detail label="Prohibited content">{style.prohibitedContent}</Detail>}
                {competitors.length > 0 && (
                  <Detail label="Known competitors">
                    <ul className="flex list-disc flex-col gap-1 pl-5">
                      {competitors.map((competitor, index) => (
                        <li key={`${index}-${competitor}`}>{competitor}</li>
                      ))}
                    </ul>
                  </Detail>
                )}
                {present(style.userInstructions) && <Detail label="Additional instructions">{style.userInstructions}</Detail>}
              </dl>
            </Disclosure>
          )}
        </div>
      </section>

        {/* Research & Sources */}
        <section aria-labelledby={`${ids}-research`} className={`${SECTION} flex flex-col gap-4 ${SECTION_GRID}`}>
          <CardHeader id={`${ids}-research`} title="Research & Sources" action={<EditButton label="Edit Research & Sources" onClick={() => onEdit(3)} />} />
          <div className="flex min-w-0 flex-col gap-5">
          <dl className="flex flex-col gap-3">
            <Detail label="Market & competitor research">{research.includeMarketResearch ? "Included" : "Not included"}</Detail>
            <Detail label="Reference links">{links.length > 0 ? `${links.length} ${links.length === 1 ? "link" : "links"}` : "None added"}</Detail>
            <Detail label="Notes">{hasNotes ? "Added" : "None added"}</Detail>
          </dl>
          {(links.length > 0 || hasNotes) && (
            <Disclosure title="View details">
              <dl className="flex flex-col gap-4">
                {links.length > 0 && (
                  <Detail label="Reference links">
                    <ul className="flex list-disc flex-col gap-1 pl-5">
                      {links.map((link, index) => (
                        <li key={`${index}-${link}`} className="break-all">
                          {link}
                        </li>
                      ))}
                    </ul>
                  </Detail>
                )}
                {hasNotes && <Detail label="Notes">{research.sourceNotes}</Detail>}
              </dl>
            </Disclosure>
          )}
        </div>
      </section>
      </div>
    </div>
  );
}
