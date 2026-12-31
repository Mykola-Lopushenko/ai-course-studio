import { useId, useState } from "react";
import { Link } from "react-router-dom";
import { IconChevronDown, IconChevronUp } from "@/components/icons";
import { ExpandableText } from "@/components/setup/ExpandableText";
import { buildCourseSummary } from "@/lib/courseSummary";
import type { CourseDetail } from "@ai-course-builder/shared";

/**
 * Read-only disclosure of the reference links and notes typed into the Intake form (`intakeDraft.researchAndSources`).
 * These are saved with the course details; they are NOT source records, are not uploaded or processed, and so have no
 * Ready / Processing status. Nothing here is migrated, copied or written anywhere. Renders nothing when there are none.
 */
export function LegacyReferences({ course }: { course: CourseDetail }) {
  const { links, notes } = buildCourseSummary(course).legacyReferences;
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const headingId = useId();

  if (links.length === 0 && notes === null) return null;

  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-3 rounded-lg border border-dashed border-border p-4">
      <h3 id={headingId} className="text-[18px] font-semibold leading-snug">
        References saved in course details
      </h3>
      <p className="text-[14px] leading-relaxed text-muted-foreground">
        You added these while filling in your course details. They are not uploaded or processed sources, so they have no status.
      </p>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((value) => !value)}
        className="inline-flex min-h-11 w-fit items-center gap-2 rounded-md text-[15px] font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1"
      >
        {open ? "Hide saved references" : "Show saved references"}
        {open ? <IconChevronUp aria-hidden="true" className="h-4 w-4" /> : <IconChevronDown aria-hidden="true" className="h-4 w-4" />}
      </button>
      <div id={panelId} hidden={!open} className="flex flex-col gap-4 [&[hidden]]:hidden">
        {links.length > 0 && (
          <div className="flex flex-col gap-1.5">
            <h4 className="text-[14px] font-medium text-muted-foreground">Reference links</h4>
            <ul className="flex list-disc flex-col gap-1 pl-5 text-[16px]">
              {links.map((link, index) => (
                <li key={`${index}-${link}`} className="break-all">
                  {link}
                </li>
              ))}
            </ul>
          </div>
        )}
        {notes !== null && (
          <div className="flex flex-col gap-1.5">
            <h4 className="text-[14px] font-medium text-muted-foreground">Notes</h4>
            <ExpandableText text={notes} className="text-[16px] leading-relaxed" />
          </div>
        )}
        <Link
          to={`/app/courses/${course.id}/intake`}
          className="inline-flex min-h-11 w-fit items-center rounded-md text-[15px] font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1"
        >
          Edit in intake
        </Link>
      </div>
    </section>
  );
}
