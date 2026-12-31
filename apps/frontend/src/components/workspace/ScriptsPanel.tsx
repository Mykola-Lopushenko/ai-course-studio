import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { cn } from "@/lib/utils";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { IconArrowRight, IconChevronUp, IconChevronDown } from "@/components/icons";
import { useCurrentOutlineVersion } from "@/hooks/useOutline";
import { useCurrentScriptsForLessons } from "@/hooks/useScripts";
import { groupLessonsByModule } from "@/lib/outline-lessons";
import type { ScriptVersion } from "@ai-course-builder/shared";

interface ScriptsPanelProps {
  courseId: string;
  /**
   * UX-3B.3: a module id from the Lessons page's `?module=` deep link. It is only honoured when it names a module of the
   * CURRENT outline (an unknown id is ignored, so a stale or hand-edited URL falls back to the default expansion).
   */
  focusModuleId?: string;
}

/**
 * Visual-alignment follow-up: same semantic language as the approved
 * Outline reference design (OutlineVersionPanel's status badges) applied
 * to the actual statuses a ScriptVersion can carry here (scriptStatusSchema
 * reuses the shared canonicalBriefStatusSchema, same as OutlineVersion).
 * approved/waived -> success, stale -> warning, in_review -> the existing
 * subtle primary/purple "default" badge variant (a generated-but-not-yet-
 * approved script is genuinely "in review" - the same state Outline maps
 * this way), and everything else (no script yet, or any other value this
 * panel doesn't otherwise distinguish) stays muted rather than inventing a
 * new treatment for it.
 */
function scriptBadgeVariant(status: ScriptVersion["status"]): "success" | "warning" | "default" | "muted" {
  if (status === "approved" || status === "waived") return "success";
  if (status === "stale") return "warning";
  if (status === "in_review") return "default";
  return "muted";
}

/**
 * Course-level Scripts stage. This is an overview/navigation surface only:
 * it groups every lesson from the current outline under its module (per
 * the frontend spec's "course map: Module 1 -> Lesson 1.1 / 1.2" shape)
 * with its real script status, and links each lesson into the existing
 * per-lesson LessonWorkspacePage (LessonScriptPanel), which remains the
 * one place scripts are actually generated, edited, approved, and
 * versioned. Nothing here duplicates that editor or invents parallel
 * script state - status comes straight from useCurrentScriptsForLessons,
 * which shares its query cache with the per-lesson hook.
 *
 * CourseDetailPage only renders this once the current outline is approved
 * (or waived) - see its "script" stage branch - so this component assumes
 * an outline-ready course and doesn't re-check approval itself.
 *
 * "Approved" in every progress count below means the lesson's current
 * script has status === "approved" specifically - not "in_review",
 * "stale", or "waived". Those other statuses qualify a script as
 * "downstream-ready" elsewhere in this codebase (see script.ts's doc
 * comment on scriptStatusSchema), but nothing in the design
 * defines progress-counting semantics that broaden "approved" to include
 * them, so this reads the literal status.
 */
export function ScriptsPanel({ courseId, focusModuleId }: ScriptsPanelProps) {
  const outlineQuery = useCurrentOutlineVersion(courseId);
  const outline = outlineQuery.data?.outline ?? null;
  const moduleGroups = outline ? groupLessonsByModule(outline) : [];
  const orderedLessonIds = moduleGroups.flatMap((group) => group.lessons.map((lesson) => lesson.id));

  const scriptQueries = useCurrentScriptsForLessons(courseId, orderedLessonIds);

  // Zip the flat query-result array back up with the lesson ids that
  // produced it (useCurrentScriptsForLessons fans out exactly one query
  // per id in orderedLessonIds, same order) so each lesson row - grouped
  // under its module for display - can still look its own result up by
  // id.
  const scriptByLessonId = new Map<string, (typeof scriptQueries)[number]>();
  orderedLessonIds.forEach((lessonId, index) => {
    scriptByLessonId.set(lessonId, scriptQueries[index]);
  });

  const allScriptsSettled = scriptQueries.length === 0 || scriptQueries.every((query) => !query.isLoading);

  const [expandedModules, setExpandedModules] = useState<Record<string, boolean>>({});
  const hasAppliedDefaultExpansion = useRef(false);

  // Default expansion is applied exactly once, after every lesson's
  // script status has first resolved - so "first not-fully-approved
  // module" reflects real loaded data rather than a loading placeholder.
  // The ref guard (same pattern as CourseDetailPage's default-stage
  // effect) means a later refetch (e.g. after approving a script) never
  // clobbers a module the person has since collapsed or expanded by hand.
  useEffect(() => {
    if (hasAppliedDefaultExpansion.current) return;
    if (!outline || moduleGroups.length === 0) return;
    if (!allScriptsSettled) return;
    hasAppliedDefaultExpansion.current = true;

    const firstIncomplete = moduleGroups.find((group) => {
      if (group.lessons.length === 0) return false;
      return !group.lessons.every(
        (lesson) => scriptByLessonId.get(lesson.id)?.data?.script?.status === "approved",
      );
    });
    const requested = focusModuleId ? moduleGroups.find((group) => group.module.id === focusModuleId) : undefined;
    const target = requested ?? firstIncomplete ?? moduleGroups[0];
    setExpandedModules({ [target.module.id]: true });
  }, [outline, moduleGroups, allScriptsSettled, scriptByLessonId, focusModuleId]);

  function toggleModule(moduleId: string) {
    setExpandedModules((prev) => ({ ...prev, [moduleId]: !prev[moduleId] }));
  }

  if (outlineQuery.isLoading) {
    return <Skeleton className="h-64 w-full" />;
  }

  if (!outline || moduleGroups.every((group) => group.lessons.length === 0)) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>Scripts</CardTitle>
          <CardDescription>
            {outline
              ? "The current outline doesn't have any lessons yet."
              : "An approved outline is required before lesson scripts can be listed here."}
          </CardDescription>
        </CardHeader>
      </Card>
    );
  }

  const totalLessons = orderedLessonIds.length;
  const approvedLessons = orderedLessonIds.filter(
    (lessonId) => scriptByLessonId.get(lessonId)?.data?.script?.status === "approved",
  ).length;

  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <CardTitle>Scripts</CardTitle>
          <p className="pt-1 text-right text-xs text-muted-foreground">
            {allScriptsSettled ? (
              <>
                <span className="text-sm font-semibold text-foreground">
                  {approvedLessons} / {totalLessons}
                </span>{" "}
                scripts approved
              </>
            ) : (
              "Checking scripts..."
            )}
          </p>
        </div>
        <CardDescription>
          Scripts are generated, reviewed, and approved one lesson at a time. Open a module below to work on
          its lessons.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {moduleGroups.map((group, moduleIndex) => {
          const isExpanded = expandedModules[group.module.id] ?? false;
          const moduleLessonResults = group.lessons.map((lesson) => scriptByLessonId.get(lesson.id));
          const moduleSettled = moduleLessonResults.every((result) => !result?.isLoading);
          const moduleApprovedCount = moduleLessonResults.filter(
            (result) => result?.data?.script?.status === "approved",
          ).length;
          const panelId = `scripts-module-panel-${group.module.id}`;

          return (
            // One visible structural container per module (the approved
            // Outline's module-boundary treatment: full-opacity
            // `border-border`, no background tint) - lessons inside it are
            // lightweight rows, not individually bordered cards. Depth-
            // polish follow-up: the expanded ("active") module gets one
            // restrained extra level of elevation (a small shadow, on top
            // of the page-level shadow the shared Card already carries) -
            // collapsed modules stay flat, bordered only.
            <div
              key={group.module.id}
              className={cn("rounded-lg border border-border transition-shadow", isExpanded && "shadow-sm")}
            >
              <button
                type="button"
                aria-expanded={isExpanded}
                aria-controls={panelId}
                onClick={() => toggleModule(group.module.id)}
                className="flex w-full flex-wrap items-start justify-between gap-3 rounded-lg bg-muted/15 px-4 py-4 text-left transition-colors hover:bg-muted/60"
              >
                <span className="flex items-start gap-3">
                  <span className="pt-0.5">
                    {isExpanded ? (
                      <IconChevronUp className="h-4 w-4 flex-shrink-0 text-muted-foreground" aria-hidden="true" />
                    ) : (
                      <IconChevronDown className="h-4 w-4 flex-shrink-0 text-muted-foreground" aria-hidden="true" />
                    )}
                  </span>
                  {/* Module micro-label above the title - same read-first
                      hierarchy as the approved Outline's "MODULE N" label,
                      rather than "Module N: Title" inline on one line. */}
                  <span className="flex flex-col gap-0.5">
                    <span className="text-[12px] font-semibold uppercase tracking-wide text-muted-foreground">
                      Module {moduleIndex + 1}
                    </span>
                    {group.module.title && (
                      <span className="break-words text-[18px] font-semibold leading-snug text-foreground lg:text-[20px]">
                        {group.module.title}
                      </span>
                    )}
                  </span>
                </span>
                <span className="shrink-0 pt-0.5 text-[14px] text-muted-foreground">
                  {moduleSettled ? (
                    <>
                      <span className="font-medium text-foreground">
                        {moduleApprovedCount} / {group.lessons.length}
                      </span>{" "}
                      approved
                    </>
                  ) : (
                    "Checking..."
                  )}
                </span>
              </button>

              {isExpanded && (
                // Lightweight rows separated by subtle dividers, not
                // individually-bordered cards - the module container above
                // already provides the boundary. `border-t` (skipped on
                // the first row) sits between the module header's own
                // separator and the next row rather than doubling up.
                <div id={panelId} className="flex flex-col border-t border-border px-4 pb-1">
                  {group.lessons.map((lesson, lessonIndex) => {
                    const result = scriptByLessonId.get(lesson.id);
                    const script = result?.data?.script ?? null;
                    const isChecking = result?.isLoading ?? false;

                    return (
                      <div
                        key={lesson.id}
                        className={cn(
                          "flex flex-col items-start gap-3 py-4 transition-colors hover:bg-muted/40 sm:flex-row sm:items-center sm:justify-between",
                          lessonIndex > 0 && "border-t border-border/70",
                        )}
                      >
                        <div className="flex min-w-0 flex-1 items-start gap-3">
                          <span className="min-w-[2.5rem] flex-shrink-0 pt-0.5 text-[14px] tabular-nums text-muted-foreground">
                            {moduleIndex + 1}.{lessonIndex + 1}
                          </span>
                          {/* The full lesson title: it wraps instead of being truncated. */}
                          <p className="min-w-0 flex-1 break-words text-[16px] font-semibold leading-snug md:text-[17px]">
                            {lesson.title}
                          </p>
                        </div>
                        <div className="flex flex-wrap items-center gap-3 pl-[3.25rem] sm:pl-0">
                          {isChecking ? (
                            <Badge variant="muted">Checking...</Badge>
                          ) : script ? (
                            <Badge variant={scriptBadgeVariant(script.status)}>{script.status}</Badge>
                          ) : (
                            <Badge variant="muted" className="border border-border/60">
                              No script yet
                            </Badge>
                          )}
                          <Link to={`/app/courses/${courseId}/lessons/${lesson.id}`}>
                            <Button variant="outline" className="flex items-center gap-1.5">
                              {script ? "Open" : "Generate"}
                              <IconArrowRight aria-hidden="true" className="h-4 w-4" />
                            </Button>
                          </Link>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
      </CardContent>
    </Card>
  );
}
