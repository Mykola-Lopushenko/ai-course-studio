import { useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { useEffect, useState, type KeyboardEvent } from "react";
import { cn } from "@/lib/utils";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { AlertDialog } from "@/components/ui/alert-dialog";
import {
  IconLayers,
  IconAlertTriangle,
  IconArrowRight,
  IconPlus,
  IconTrash,
  IconRefresh,
  IconChevronUp,
  IconChevronDown,
  IconCheckCircle,
  IconMoreHorizontal,
  IconEdit,
} from "@/components/icons";
import { useStartGeneration } from "@/hooks/useGeneration";
import { GenerationJobStatus } from "@/components/workspace/GenerationJobStatus";
import { AutosaveFieldStatus } from "@/components/workspace/AutosaveFieldStatus";
import { OutlineRegenerateDialog } from "@/components/workspace/OutlineRegenerateDialog";
import { OutlineVersionHistory } from "@/components/workspace/OutlineVersionHistory";
import { useAutosave } from "@/hooks/useAutosave";
import {
  useCurrentOutlineVersion,
  currentOutlineVersionKey,
  useApproveOutlineVersion,
  useWaiveOutlineVersion,
  useOutlineQualityWarnings,
  useModuleImpact,
  useLessonImpact,
  useEditOutlineModule,
  useAddOutlineModule,
  useDeleteOutlineModule,
  useReorderOutlineModules,
  useSetModuleReviewStatus,
  useEditOutlineLesson,
  useAddOutlineLesson,
  useDeleteOutlineLesson,
  useReorderOutlineLessons,
  useSetLessonReviewStatus,
  useEditOutlineTopic,
  useAddOutlineTopic,
  useDeleteOutlineTopic,
  useReorderOutlineTopics,
} from "@/hooks/useOutline";
import type { OutlineImpact, OutlineLesson, OutlineModule, OutlineTopic, OutlineVersion } from "@ai-course-builder/shared";

function describeImpact(impact: OutlineImpact | undefined): string {
  if (!impact) return "Checking what this affects...";
  const { affectedLessonIds, affectedScriptVersionIds, affectedSlideDeckVersionIds } = impact;
  if (affectedScriptVersionIds.length === 0 && affectedSlideDeckVersionIds.length === 0) {
    return affectedLessonIds.length > 1
      ? `This affects ${affectedLessonIds.length} lesson(s), with no live scripts or slides yet.`
      : "No live scripts or slides depend on this yet.";
  }
  const parts: string[] = [];
  if (affectedLessonIds.length) parts.push(`${affectedLessonIds.length} lesson(s)`);
  if (affectedScriptVersionIds.length) parts.push(`${affectedScriptVersionIds.length} script version(s)`);
  if (affectedSlideDeckVersionIds.length) parts.push(`${affectedSlideDeckVersionIds.length} slide deck version(s)`);
  return `This affects ${parts.join(", ")}, which may become stale.`;
}

function formatDuration(duration: number | null | undefined): string {
  return duration != null ? `${duration} min` : "No duration set";
}

/**
 * Task 11: non-blocking coverage/duplicate-objective/duration-tolerance
 * warnings. UI cleanup (Task 10 follow-up): collapsed by default behind a
 * compact one-line summary ("N quality warnings") instead of an
 * always-expanded box, since a long warning list was dominating the
 * workspace. The detailed list remains fully accessible via the toggle.
 */
function QualityWarningsSummary({ courseId, versionId }: { courseId: string; versionId: string }) {
  const { data } = useOutlineQualityWarnings(courseId, versionId);
  const warnings = data?.warnings ?? [];
  const [open, setOpen] = useState(false);
  if (warnings.length === 0) return null;

  return (
    <div className="flex flex-col gap-1.5 rounded-md border border-warning/30 bg-warning/10 p-3">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-warning"
      >
        <IconAlertTriangle className="h-3.5 w-3.5" />
        {warnings.length} quality warning{warnings.length === 1 ? "" : "s"}
        {open ? <IconChevronUp className="h-3.5 w-3.5" /> : <IconChevronDown className="h-3.5 w-3.5" />}
      </button>
      {open && (
        <ul className="flex flex-col gap-1 text-sm text-warning">
          {warnings.map((w, idx) => (
            <li key={`${w.code}-${w.moduleId ?? ""}-${w.lessonId ?? ""}-${idx}`}>{w.message}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

/**
 * Semantic status mapping (visual-polish follow-up): `reviewStatus` is a
 * strict two-value enum (`"pending" | "approved"` -
 * packages/shared/src/schemas/outline.ts), so this is the full set of
 * states this badge ever needs to represent - approved reads as success
 * (green), and pending reads as "needs attention" (warning/amber) rather
 * than neutral muted gray, so an un-reviewed module/lesson is easy to spot
 * while scanning. Used at both the module and lesson level.
 */
function ReviewBadge({ approved }: { approved: boolean }) {
  return <Badge variant={approved ? "success" : "warning"}>{approved ? "Reviewed" : "Needs review"}</Badge>;
}

/**
 * Collapse/expand chevron toggle. Used by LessonEditor (single-active-
 * module follow-up removed ModuleEditor's own use of this - a module's
 * "expanded" state is now just "is the active tab", handled by
 * ModuleTabList/OutlineModulesEditor instead). A plain `<button>` with
 * `aria-expanded` so the collapsed/expanded state is exposed to
 * assistive tech, not just conveyed by the icon.
 */
function ExpandToggle({
  expanded,
  onToggle,
  label,
}: {
  expanded: boolean;
  onToggle: () => void;
  label: string;
}) {
  return (
    <button
      type="button"
      aria-expanded={expanded}
      aria-label={label}
      onClick={onToggle}
      className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
    >
      {expanded ? <IconChevronUp className="h-4 w-4" /> : <IconChevronDown className="h-4 w-4" />}
    </button>
  );
}

/**
 * Secondary structural actions (reorder + destructive delete) for a
 * module/lesson/topic, folded behind a single compact disclosure instead
 * of always-visible controls. Manual browser-review follow-up: the
 * always-visible up/down chevrons that used to sit next to modules and
 * lessons were being mistaken for navigation/expand controls, which
 * caused accidental reordering. Reuses the same "click to reveal more"
 * disclosure idiom already used by OutlineVersionHistory's "Show version
 * history" toggle (and, before this change, OverflowDeleteAction) rather
 * than introducing a new dropdown/menu component or dependency.
 *
 * The toggle's accessible name identifies which kind of item it acts on
 * (e.g. "More module actions" vs. "More lesson actions") since a module's
 * menu and one of its lessons' menus can be on screen at the same time,
 * and a shared generic "More actions" name would no longer distinguish
 * them. "Move {itemLabel} up" is omitted at the first position and
 * "Move {itemLabel} down" at the last, matching the previous
 * first/last-aware disabling. Delete is styled as visually secondary/
 * destructive relative to the Move actions, same as before.
 *
 * The backend reorder mutations and ordering behavior are completely
 * unchanged - this only changes how the actions are exposed in the UI.
 */
function MoreActionsMenu({
  itemLabel,
  isFirst,
  isLast,
  onMoveUp,
  onMoveDown,
  deleteLabel,
  onDelete,
  pending,
}: {
  itemLabel: string;
  isFirst: boolean;
  isLast: boolean;
  onMoveUp: () => void;
  onMoveDown: () => void;
  deleteLabel: string;
  onDelete: () => void;
  pending: boolean;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className="flex items-center gap-1">
      <Button
        size="sm"
        variant="ghost"
        className="h-8 w-8 p-0 text-muted-foreground hover:text-foreground"
        aria-haspopup="true"
        aria-expanded={open}
        aria-label={`More ${itemLabel} actions`}
        onClick={() => setOpen((v) => !v)}
      >
        <IconMoreHorizontal className="h-4 w-4" />
      </Button>
      {open && (
        <div className="flex flex-wrap items-center gap-1">
          {!isFirst && (
            <Button size="sm" variant="ghost" onClick={onMoveUp}>
              <IconChevronUp className="h-3.5 w-3.5" /> {`Move ${itemLabel} up`}
            </Button>
          )}
          {!isLast && (
            <Button size="sm" variant="ghost" onClick={onMoveDown}>
              <IconChevronDown className="h-3.5 w-3.5" /> {`Move ${itemLabel} down`}
            </Button>
          )}
          <Button
            size="sm"
            variant="ghost"
            className="text-danger hover:text-danger"
            disabled={pending}
            onClick={onDelete}
          >
            <IconTrash className="h-3.5 w-3.5" /> {deleteLabel}
          </Button>
        </div>
      )}
    </div>
  );
}

// --- Topics -----------------------------------------------------------------

function TopicRow({
  courseId,
  topic,
  isFirst,
  isLast,
  onMoveUp,
  onMoveDown,
}: {
  courseId: string;
  topic: OutlineTopic;
  isFirst: boolean;
  isLast: boolean;
  onMoveUp: () => void;
  onMoveDown: () => void;
}) {
  const editTopic = useEditOutlineTopic(courseId);
  const deleteTopic = useDeleteOutlineTopic(courseId);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const title = useAutosave({
    id: `topic-${topic.id}-title`,
    value: topic.title,
    onSave: (value) => editTopic.mutateAsync({ topicId: topic.id, input: { title: value } }),
  });

  return (
    <li
      aria-label={`Topic: ${topic.title}`}
      className="flex items-center gap-2 rounded-md border border-border/60 px-2 py-1.5"
    >
      <Input
        value={title.draft}
        onChange={(e) => title.onChange(e.target.value)}
        className="h-8 flex-1 text-sm"
        aria-label="Topic title"
      />
      <AutosaveFieldStatus status={title.status} error={title.error} onRetry={title.retry} />
      <MoreActionsMenu
        itemLabel="topic"
        isFirst={isFirst}
        isLast={isLast}
        onMoveUp={onMoveUp}
        onMoveDown={onMoveDown}
        deleteLabel="Delete topic"
        pending={deleteTopic.isPending}
        onDelete={() => setConfirmDelete(true)}
      />
      <AlertDialog
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title="Delete this topic?"
        description={`"${topic.title}" will be removed from this lesson. This cannot be undone.`}
        confirmLabel="Delete topic"
        destructive
        isConfirming={deleteTopic.isPending}
        onConfirm={async () => {
          await deleteTopic.mutateAsync(topic.id);
          setConfirmDelete(false);
        }}
      />
    </li>
  );
}

function AddTopicForm({ courseId, lessonId }: { courseId: string; lessonId: string }) {
  const addTopic = useAddOutlineTopic(courseId);
  const [title, setTitle] = useState("");
  const [error, setError] = useState<string | null>(null);

  async function handleAdd() {
    if (!title.trim()) return;
    setError(null);
    try {
      await addTopic.mutateAsync({ lessonId, input: { title: title.trim() } });
      setTitle("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not add this topic.");
    }
  }

  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center gap-2">
        <Input
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="Add a topic..."
          className="h-8 text-sm"
          onKeyDown={(e) => {
            if (e.key === "Enter") void handleAdd();
          }}
        />
        <Button size="sm" variant="outline" disabled={addTopic.isPending || !title.trim()} onClick={handleAdd}>
          <IconPlus className="h-3.5 w-3.5" /> Add topic
        </Button>
      </div>
      {error && <p className="text-xs text-danger">{error}</p>}
    </div>
  );
}

function TopicsEditor({ courseId, lessonId, topics }: { courseId: string; lessonId: string; topics: OutlineTopic[] }) {
  const reorder = useReorderOutlineTopics(courseId);
  const sorted = [...topics].sort((a, b) => a.order - b.order);

  function move(index: number, direction: -1 | 1) {
    const next = [...sorted];
    const target = index + direction;
    if (target < 0 || target >= next.length) return;
    [next[index], next[target]] = [next[target], next[index]];
    void reorder.mutateAsync({ lessonId, orderedIds: next.map((t) => t.id) });
  }

  return (
    <div className="flex flex-col gap-2 pl-4">
      <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">Topics</p>
      {sorted.length === 0 && <p className="text-xs text-muted-foreground">No topics yet.</p>}
      <ul className="flex flex-col gap-1.5">
        {sorted.map((topic, idx) => (
          <TopicRow
            key={topic.id}
            courseId={courseId}
            topic={topic}
            isFirst={idx === 0}
            isLast={idx === sorted.length - 1}
            onMoveUp={() => move(idx, -1)}
            onMoveDown={() => move(idx, 1)}
          />
        ))}
      </ul>
      <AddTopicForm courseId={courseId} lessonId={lessonId} />
    </div>
  );
}

// --- Lessons ------------------------------------------------------------------

/**
 * UI cleanup (Task 10 follow-up): collapsed by default so a course with
 * many lessons doesn't render as one enormous always-open form. Collapsed,
 * a lesson shows only its title, duration, and review status plus the
 * expand affordance - no objective, topics, add-topic controls, or
 * regenerate/review/delete actions. Expanding reveals the full existing
 * editor unchanged. All hooks below are declared unconditionally (as
 * required by the Rules of Hooks); only the JSX they feed is gated on
 * `expanded`, so nothing about autosave, generation, or mutation behavior
 * changes - a collapsed lesson simply never renders the inputs that would
 * trigger them.
 *
 * Single-expanded-lesson follow-up: `expanded`/`onToggleExpand` are now
 * owned by the parent ModuleEditor (one `expandedLessonId` for all of its
 * lessons) rather than each LessonEditor keeping its own independent
 * `useState` - that's what lets opening one lesson collapse whichever
 * other lesson in the same module was open, with a single source of
 * truth instead of N independent booleans that could disagree.
 *
 * Reading-first follow-up (visual hierarchy pilot): when expanded, this
 * now defaults to a READ view of Objective/Topics (plain prose + a
 * numbered list) instead of always-open Inputs, with one lesson-level
 * `editingContent` toggle ("Edit content" / "Done editing") that swaps
 * just those two fields into their existing editable form. This is pure
 * local UI state layered on top of the exact same `objective`/topics
 * autosave and mutation calls declared below - nothing about how a value
 * is saved changed, only when the input for it is visible. Title,
 * Duration, and the action row (Regenerate/Mark reviewed/overflow) are
 * deliberately left out of this toggle - they already read fine (Title
 * has its own collapsed/expanded read state; Duration is a single small
 * field; actions are actions, not content) - so the pilot stays scoped to
 * the two fields the design review actually called out as looking too
 * form-like. `moduleIndex`/`lessonIndex` are 0-based positions used only
 * to render a visual "module.lesson" number (e.g. "1.2") - nothing
 * persisted, purely derived from existing order.
 */
function LessonEditor({
  courseId,
  module,
  lesson,
  isFirst,
  isLast,
  onMoveUp,
  onMoveDown,
  expanded,
  onToggleExpand,
  moduleIndex,
  lessonIndex,
}: {
  courseId: string;
  module: OutlineModule;
  lesson: OutlineLesson;
  isFirst: boolean;
  isLast: boolean;
  onMoveUp: () => void;
  onMoveDown: () => void;
  expanded: boolean;
  onToggleExpand: () => void;
  moduleIndex: number;
  lessonIndex: number;
}) {
  const queryClient = useQueryClient();
  const editLesson = useEditOutlineLesson(courseId);
  const deleteLesson = useDeleteOutlineLesson(courseId);
  const setReview = useSetLessonReviewStatus(courseId);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [regenerateOpen, setRegenerateOpen] = useState(false);
  // Reading-first follow-up: defaults to read mode every time a lesson is
  // (re-)expanded - this is local presentation state only, never touched
  // by autosave/save status, so toggling it never loses or discards a
  // pending edit (the debounced save in useAutosave keeps running
  // regardless of which view is currently rendered).
  const [editingContent, setEditingContent] = useState(false);
  const impact = useLessonImpact(courseId, confirmDelete ? lesson.id : undefined);
  const generation = useStartGeneration(courseId, "outline_lesson", {
    onSucceeded: () => queryClient.invalidateQueries({ queryKey: currentOutlineVersionKey(courseId) }),
  });

  const title = useAutosave({
    id: `lesson-${lesson.id}-title`,
    value: lesson.title,
    onSave: (value) => editLesson.mutateAsync({ lessonId: lesson.id, input: { title: value } }),
  });
  const objective = useAutosave({
    id: `lesson-${lesson.id}-objective`,
    value: lesson.objective ?? "",
    onSave: (value) => editLesson.mutateAsync({ lessonId: lesson.id, input: { objective: value || null } }),
  });
  const duration = useAutosave({
    id: `lesson-${lesson.id}-duration`,
    value: lesson.duration != null ? String(lesson.duration) : "",
    onSave: (value) =>
      editLesson.mutateAsync({
        lessonId: lesson.id,
        input: { duration: value.trim() === "" ? null : Number(value) },
      }),
  });

  const approved = lesson.reviewStatus === "approved";
  const lessonNumber = `${moduleIndex + 1}.${lessonIndex + 1}`;
  const sortedTopics = [...lesson.topics].sort((a, b) => a.order - b.order);

  return (
    <section
      aria-label={`Lesson: ${lesson.title}`}
      className={cn(
        "flex flex-col transition-colors",
        // Expanded: a clearly bounded "current work area" - a full-opacity
        // border plus a subtle tint, distinct from the plain rows around
        // it, without becoming a large heavy card. Collapsed: a lightweight
        // row, not a card - separated from its neighbors with a top
        // border (skipped on the first row, since the module header's own
        // border-b above already closes that side) rather than a border on
        // every side.
        expanded
          ? "my-1 gap-5 rounded-md border border-border bg-muted/30 p-4"
          : cn("gap-1 px-2 py-2.5 hover:bg-muted/50", !isFirst && "border-t border-border/70"),
      )}
    >
      <div className="flex items-start gap-2">
        <ExpandToggle
          expanded={expanded}
          onToggle={onToggleExpand}
          label={expanded ? "Collapse lesson" : "Expand lesson"}
        />
        <div className="flex flex-1 flex-wrap items-center gap-2">
          <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{lessonNumber}</span>
          {expanded ? (
            <>
              <Input
                value={title.draft}
                onChange={(e) => title.onChange(e.target.value)}
                className="h-9 min-w-[12rem] flex-1 text-base font-semibold"
                aria-label="Lesson title"
              />
              <AutosaveFieldStatus status={title.status} error={title.error} onRetry={title.retry} />
            </>
          ) : (
            <span className="min-w-[8rem] flex-1 truncate text-sm font-semibold">{lesson.title}</span>
          )}
          <span className="whitespace-nowrap text-xs text-muted-foreground">{formatDuration(lesson.duration)}</span>
          <ReviewBadge approved={approved} />
          {expanded && (
            <Link
              to={`/app/courses/${courseId}/lessons/${lesson.id}`}
              className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
            >
              Open lesson workspace <IconArrowRight className="h-3 w-3" />
            </Link>
          )}
        </div>
      </div>

      {expanded && (
        <>
          <div className="flex flex-col gap-5 border-t border-border pl-4 pt-4 sm:flex-row sm:items-start">
            <div className="flex flex-1 flex-col gap-4">
              <div className="flex items-center justify-end">
                <Button size="sm" variant="outline" onClick={() => setEditingContent((v) => !v)}>
                  <IconEdit className="h-3.5 w-3.5" /> {editingContent ? "Done editing" : "Edit content"}
                </Button>
              </div>
              {editingContent ? (
                <div className="flex flex-col gap-1">
                  <label className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                    Objective
                  </label>
                  <div className="flex items-center gap-2">
                    <Input
                      value={objective.draft}
                      onChange={(e) => objective.onChange(e.target.value)}
                      className="h-8 text-sm"
                      placeholder="What will the learner be able to do?"
                    />
                    <AutosaveFieldStatus status={objective.status} error={objective.error} onRetry={objective.retry} />
                  </div>
                </div>
              ) : (
                <div className="flex flex-col gap-1">
                  <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Objective</p>
                  <p className="text-sm leading-relaxed text-foreground">
                    {lesson.objective ? (
                      lesson.objective
                    ) : (
                      <span className="text-muted-foreground">No objective yet.</span>
                    )}
                  </p>
                </div>
              )}

              {editingContent ? (
                <TopicsEditor courseId={courseId} lessonId={lesson.id} topics={lesson.topics} />
              ) : (
                <div className="flex flex-col gap-1">
                  <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Topics</p>
                  {sortedTopics.length === 0 ? (
                    <p className="text-sm text-muted-foreground">No topics yet.</p>
                  ) : (
                    <ol className="flex flex-col gap-1">
                      {sortedTopics.map((topic, idx) => (
                        <li key={topic.id} className="flex gap-2 text-sm text-foreground">
                          <span className="tabular-nums text-muted-foreground">
                            {String(idx + 1).padStart(2, "0")}
                          </span>
                          <span>{topic.title}</span>
                        </li>
                      ))}
                    </ol>
                  )}
                </div>
              )}
            </div>
            <div className="flex w-32 flex-col gap-1">
              <label className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                Duration (min)
              </label>
              <div className="flex items-center gap-2">
                <Input
                  type="number"
                  min={0}
                  value={duration.draft}
                  onChange={(e) => duration.onChange(e.target.value)}
                  className="h-8 text-sm"
                />
                <AutosaveFieldStatus status={duration.status} error={duration.error} onRetry={duration.retry} />
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 pl-4">
            <Button
              size="sm"
              variant="outline"
              onClick={() => setRegenerateOpen(true)}
              disabled={generation.isStarting || generation.isPolling}
            >
              <IconRefresh className="h-3.5 w-3.5" /> Regenerate lesson
            </Button>
            <Button
              size="sm"
              variant={approved ? "outline" : "default"}
              disabled={setReview.isPending}
              onClick={() => setReview.mutate({ lessonId: lesson.id, approved: !approved })}
            >
              <IconCheckCircle className="h-3.5 w-3.5" /> {approved ? "Unmark reviewed" : "Mark reviewed"}
            </Button>
            <MoreActionsMenu
              itemLabel="lesson"
              isFirst={isFirst}
              isLast={isLast}
              onMoveUp={onMoveUp}
              onMoveDown={onMoveDown}
              deleteLabel="Delete lesson"
              pending={deleteLesson.isPending}
              onDelete={() => setConfirmDelete(true)}
            />
          </div>

          <GenerationJobStatus generation={generation} />

          <OutlineRegenerateDialog
            open={regenerateOpen}
            onOpenChange={setRegenerateOpen}
            title="Regenerate lesson"
            targetLabel={lesson.title}
            generation={generation}
            stageInput={{ lessonId: lesson.id }}
          />
        </>
      )}

      <AlertDialog
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title="Delete this lesson?"
        description={`"${lesson.title}" and its topics will be removed from module "${module.title}". ${describeImpact(
          impact.data?.impact,
        )}`}
        confirmLabel="Delete lesson"
        destructive
        isConfirming={deleteLesson.isPending}
        onConfirm={async () => {
          await deleteLesson.mutateAsync(lesson.id);
          setConfirmDelete(false);
        }}
      />
    </section>
  );
}

function AddLessonForm({ courseId, moduleId }: { courseId: string; moduleId: string }) {
  const addLesson = useAddOutlineLesson(courseId);
  const [title, setTitle] = useState("");
  const [error, setError] = useState<string | null>(null);

  async function handleAdd() {
    if (!title.trim()) return;
    setError(null);
    try {
      await addLesson.mutateAsync({ moduleId, input: { title: title.trim() } });
      setTitle("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not add this lesson.");
    }
  }

  return (
    <div className="flex flex-col gap-1 pl-4">
      <div className="flex items-center gap-2">
        <Input
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="Add a lesson..."
          className="h-8 text-sm"
          onKeyDown={(e) => {
            if (e.key === "Enter") void handleAdd();
          }}
        />
        <Button size="sm" variant="outline" disabled={addLesson.isPending || !title.trim()} onClick={handleAdd}>
          <IconPlus className="h-3.5 w-3.5" /> Add lesson
        </Button>
      </div>
      {error && <p className="text-xs text-danger">{error}</p>}
    </div>
  );
}

// --- Modules ------------------------------------------------------------------

/**
 * Single-active-module follow-up: a module's own collapse/expand concept
 * is gone - OutlineModulesEditor now renders exactly one ModuleEditor at a
 * time (the active tab's module), so "selected" already means "fully
 * shown". What used to be the module's own expand/collapse toggle is
 * replaced by the module tab list one level up; this component always
 * renders its full content (objective, duration, lessons, actions).
 *
 * It still owns one thing locally: `expandedLessonId`, the single source
 * of truth for which of ITS lessons (if any) is expanded, so opening one
 * lesson collapses whichever other lesson in this module was open.
 * Switching the active module tab unmounts this component entirely, so a
 * freshly-selected module always starts with all of its lessons collapsed
 * - matching "lessons collapsed by default" for whichever module you look
 * at.
 */
function ModuleEditor({
  courseId,
  module,
  isFirst,
  isLast,
  onMoveUp,
  onMoveDown,
  onBeforeDelete,
  moduleIndex,
}: {
  courseId: string;
  module: OutlineModule;
  isFirst: boolean;
  isLast: boolean;
  onMoveUp: () => void;
  onMoveDown: () => void;
  onBeforeDelete: () => void;
  /** 0-based position of this module among its course's modules - used
   *  only to derive the visual "module.lesson" numbering (e.g. "1.2") on
   *  each of its lessons; nothing persisted. */
  moduleIndex: number;
}) {
  const queryClient = useQueryClient();
  const editModule = useEditOutlineModule(courseId);
  const deleteModule = useDeleteOutlineModule(courseId);
  const reorderLessons = useReorderOutlineLessons(courseId);
  const setReview = useSetModuleReviewStatus(courseId);
  const [expandedLessonId, setExpandedLessonId] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [regenerateOpen, setRegenerateOpen] = useState(false);
  // Visual-polish follow-up: module title/objective/duration default to a
  // read-first presentation now, same local-UI-state pattern already used
  // by LessonEditor's `editingContent` - this never touches autosave or
  // mutation behavior, it only decides whether the existing Inputs (and
  // their existing `useAutosave` hooks below) are currently rendered.
  const [editingModule, setEditingModule] = useState(false);
  const impact = useModuleImpact(courseId, confirmDelete ? module.id : undefined);
  const generation = useStartGeneration(courseId, "outline_module", {
    onSucceeded: () => queryClient.invalidateQueries({ queryKey: currentOutlineVersionKey(courseId) }),
  });

  const title = useAutosave({
    id: `module-${module.id}-title`,
    value: module.title,
    onSave: (value) => editModule.mutateAsync({ moduleId: module.id, input: { title: value } }),
  });
  const objective = useAutosave({
    id: `module-${module.id}-objective`,
    value: module.objective ?? "",
    onSave: (value) => editModule.mutateAsync({ moduleId: module.id, input: { objective: value || null } }),
  });
  const duration = useAutosave({
    id: `module-${module.id}-duration`,
    value: module.duration != null ? String(module.duration) : "",
    onSave: (value) =>
      editModule.mutateAsync({
        moduleId: module.id,
        input: { duration: value.trim() === "" ? null : Number(value) },
      }),
  });

  const approved = module.reviewStatus === "approved";
  const lessons = [...module.lessons].sort((a, b) => a.order - b.order);

  function moveLesson(index: number, direction: -1 | 1) {
    const next = [...lessons];
    const target = index + direction;
    if (target < 0 || target >= next.length) return;
    [next[index], next[target]] = [next[target], next[index]];
    void reorderLessons.mutateAsync({ moduleId: module.id, orderedIds: next.map((l) => l.id) });
  }

  return (
    <section
      aria-label={`Module: ${module.title}`}
      // Depth-polish follow-up: this is always the single active module
      // (the tabs model only ever renders one), the same "active working
      // unit" level Scripts' expanded module sits at - so it gets the
      // same restrained extra shadow, on top of the page-level shadow the
      // shared Card already carries. The expanded lesson inside it
      // already has its own border+tint for the next level down, so no
      // shadow is added there.
      className="flex flex-col gap-4 rounded-md border border-border p-5 shadow-sm"
    >
      <div className="flex flex-col gap-3 border-b border-border pb-4">
        <div className="flex items-start justify-between gap-3">
          <div className="flex flex-1 flex-col gap-1">
            <span className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
              Module {moduleIndex + 1}
            </span>
            {editingModule ? (
              <div className="flex flex-1 flex-wrap items-center gap-2">
                <Input
                  value={title.draft}
                  onChange={(e) => title.onChange(e.target.value)}
                  className="h-10 min-w-[14rem] flex-1 text-lg font-semibold"
                  aria-label="Module title"
                />
                <AutosaveFieldStatus status={title.status} error={title.error} onRetry={title.retry} />
              </div>
            ) : (
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-lg font-semibold text-foreground">{module.title}</h3>
                <ReviewBadge approved={approved} />
              </div>
            )}
            <span className="text-xs text-muted-foreground">
              {lessons.length} lesson{lessons.length === 1 ? "" : "s"} · {formatDuration(module.duration)}
            </span>
          </div>
          <Button size="sm" variant="outline" className="shrink-0" onClick={() => setEditingModule((v) => !v)}>
            <IconEdit className="h-3.5 w-3.5" /> {editingModule ? "Done editing" : "Edit module"}
          </Button>
        </div>

        {editingModule ? (
          <div className="flex flex-col gap-2 sm:flex-row sm:items-start">
            <div className="flex flex-1 flex-col gap-1">
              <label className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                Objective
              </label>
              <div className="flex items-center gap-2">
                <Input
                  value={objective.draft}
                  onChange={(e) => objective.onChange(e.target.value)}
                  className="h-8 text-sm"
                />
                <AutosaveFieldStatus status={objective.status} error={objective.error} onRetry={objective.retry} />
              </div>
            </div>
            <div className="flex w-32 flex-col gap-1">
              <label className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                Duration (min)
              </label>
              <div className="flex items-center gap-2">
                <Input
                  type="number"
                  min={0}
                  value={duration.draft}
                  onChange={(e) => duration.onChange(e.target.value)}
                  className="h-8 text-sm"
                />
                <AutosaveFieldStatus status={duration.status} error={duration.error} onRetry={duration.retry} />
              </div>
            </div>
          </div>
        ) : (
          <p className="text-sm leading-relaxed text-foreground">
            {module.objective ? module.objective : <span className="text-muted-foreground">No objective yet.</span>}
          </p>
        )}
      </div>

      <div className="flex flex-col pl-4">
        {lessons.length === 0 && <p className="text-sm text-muted-foreground">This module has no lessons yet.</p>}
        {lessons.map((lesson, idx) => (
          <LessonEditor
            key={lesson.id}
            courseId={courseId}
            module={module}
            lesson={lesson}
            isFirst={idx === 0}
            isLast={idx === lessons.length - 1}
            onMoveUp={() => moveLesson(idx, -1)}
            onMoveDown={() => moveLesson(idx, 1)}
            expanded={lesson.id === expandedLessonId}
            onToggleExpand={() => setExpandedLessonId((prev) => (prev === lesson.id ? null : lesson.id))}
            moduleIndex={moduleIndex}
            lessonIndex={idx}
          />
        ))}
        <div className="pt-2">
          <AddLessonForm courseId={courseId} moduleId={module.id} />
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          variant="outline"
          onClick={() => setRegenerateOpen(true)}
          disabled={generation.isStarting || generation.isPolling}
        >
          <IconRefresh className="h-3.5 w-3.5" /> Regenerate module
        </Button>
        <Button
          size="sm"
          variant={approved ? "outline" : "default"}
          disabled={setReview.isPending}
          onClick={() => setReview.mutate({ moduleId: module.id, approved: !approved })}
        >
          <IconCheckCircle className="h-3.5 w-3.5" /> {approved ? "Unmark reviewed" : "Mark reviewed"}
        </Button>
        <MoreActionsMenu
          itemLabel="module"
          isFirst={isFirst}
          isLast={isLast}
          onMoveUp={onMoveUp}
          onMoveDown={onMoveDown}
          deleteLabel="Delete module"
          pending={deleteModule.isPending}
          onDelete={() => setConfirmDelete(true)}
        />
      </div>

      <GenerationJobStatus generation={generation} />

      <OutlineRegenerateDialog
        open={regenerateOpen}
        onOpenChange={setRegenerateOpen}
        title="Regenerate module"
        targetLabel={module.title}
        generation={generation}
        stageInput={{ moduleId: module.id }}
      />

      <AlertDialog
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title="Delete this module?"
        description={`"${module.title}" and all of its lessons/topics will be removed. ${describeImpact(impact.data?.impact)}`}
        confirmLabel="Delete module"
        destructive
        isConfirming={deleteModule.isPending}
        onConfirm={async () => {
          onBeforeDelete();
          await deleteModule.mutateAsync(module.id);
          setConfirmDelete(false);
        }}
      />
    </section>
  );
}

function AddModuleForm({
  courseId,
  modules,
  onAdded,
}: {
  courseId: string;
  modules: OutlineModule[];
  onAdded: (moduleId: string) => void;
}) {
  const addModule = useAddOutlineModule(courseId);
  const [title, setTitle] = useState("");
  const [error, setError] = useState<string | null>(null);

  async function handleAdd() {
    if (!title.trim()) return;
    setError(null);
    // Captured before the mutation so we can tell which module in the
    // response is the one that was just created (the backend assigns the
    // id, not us) - that id is what gets selected below, via the existing
    // mutation-result/refetch flow rather than a second round-trip.
    const existingIds = new Set(modules.map((m) => m.id));
    try {
      const result = await addModule.mutateAsync({ title: title.trim() });
      setTitle("");
      const created = result.version.modules.find((m) => !existingIds.has(m.id));
      if (created) onAdded(created.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not add this module.");
    }
  }

  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center gap-2">
        <Input
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="Add a module..."
          className="h-9 flex-1 text-sm"
          onKeyDown={(e) => {
            if (e.key === "Enter") void handleAdd();
          }}
        />
        <Button variant="outline" disabled={addModule.isPending || !title.trim()} onClick={handleAdd}>
          <IconPlus className="h-4 w-4" /> Add module
        </Button>
      </div>
      {error && <p className="text-xs text-danger">{error}</p>}
    </div>
  );
}

/**
 * Single-active-module navigation (manual browser-review follow-up): a
 * compact horizontal tablist of short "Module N" labels, standing in for
 * what used to be one accordion card per module. Genuinely behaves as
 * tabs - one tab is selected, one panel is shown - so it uses the ARIA
 * tabs pattern (role="tablist"/"tab"/"tabpanel", aria-selected, a roving
 * tabIndex) rather than a generic button row. Arrow/Home/End keys move
 * and activate the selection (the common "automatic activation" tabs
 * behavior). `overflow-x-auto` + `flex-nowrap` makes it scroll
 * horizontally instead of wrapping once there are more modules than fit.
 */
function ModuleTabList({
  modules,
  activeModuleId,
  onSelect,
}: {
  modules: OutlineModule[];
  activeModuleId: string | null;
  onSelect: (moduleId: string) => void;
}) {
  function focusTab(moduleId: string) {
    document.getElementById(`module-tab-${moduleId}`)?.focus();
  }

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const index = modules.findIndex((m) => m.id === activeModuleId);
    if (index === -1) return;
    let target: OutlineModule | undefined;
    if (event.key === "ArrowRight") {
      target = modules[(index + 1) % modules.length];
    } else if (event.key === "ArrowLeft") {
      target = modules[(index - 1 + modules.length) % modules.length];
    } else if (event.key === "Home") {
      target = modules[0];
    } else if (event.key === "End") {
      target = modules[modules.length - 1];
    } else {
      return;
    }
    event.preventDefault();
    onSelect(target.id);
    focusTab(target.id);
  }

  return (
    <div
      role="tablist"
      aria-label="Modules"
      onKeyDown={handleKeyDown}
      className="flex items-center gap-1 overflow-x-auto border-b border-border pb-2"
    >
      {modules.map((module, idx) => {
        const isActive = module.id === activeModuleId;
        return (
          <button
            key={module.id}
            id={`module-tab-${module.id}`}
            type="button"
            role="tab"
            aria-selected={isActive}
            aria-controls={`module-panel-${module.id}`}
            tabIndex={isActive ? 0 : -1}
            onClick={() => onSelect(module.id)}
            className={cn(
              "shrink-0 whitespace-nowrap rounded-md px-3 py-1.5 text-sm font-medium transition-colors",
              isActive
                ? "bg-primary text-primary-foreground"
                : "text-muted-foreground hover:bg-muted hover:text-foreground",
            )}
          >
            Module {idx + 1}
          </button>
        );
      })}
    </div>
  );
}

/**
 * Single-active-module model (manual browser-review follow-up): renders
 * ONE ModuleEditor at a time - the active tab's module - instead of one
 * accordion card per module, which still added up to a long vertical
 * page even with everything collapsed. `activeModuleId` is the one
 * source of truth for which module is showing, kept as a stable module
 * id (never an array index), so reordering or refetching the modules
 * list can't make the selection silently jump to a different module.
 *
 * An effect keeps that id valid: on first load it defaults to the first
 * module, and if the active module ever disappears from the list for a
 * reason this component didn't itself drive (e.g. it no longer exists
 * after an external change), it falls back to the first module rather
 * than pointing at nothing. The two cases this component DOES drive -
 * deleting the active module, and adding a new one - set the next
 * active id explicitly themselves (see selectAdjacentAfterDelete and
 * AddModuleForm's onAdded) rather than relying on that fallback.
 */
function OutlineModulesEditor({ courseId, version }: { courseId: string; version: OutlineVersion }) {
  const reorderModules = useReorderOutlineModules(courseId);
  const modules = [...version.modules].sort((a, b) => a.order - b.order);
  const [activeModuleId, setActiveModuleId] = useState<string | null>(modules[0]?.id ?? null);

  useEffect(() => {
    if (modules.length === 0) {
      if (activeModuleId !== null) setActiveModuleId(null);
      return;
    }
    if (activeModuleId === null || !modules.some((m) => m.id === activeModuleId)) {
      setActiveModuleId(modules[0].id);
    }
  }, [modules, activeModuleId]);

  function moveModule(index: number, direction: -1 | 1) {
    const next = [...modules];
    const target = index + direction;
    if (target < 0 || target >= next.length) return;
    [next[index], next[target]] = [next[target], next[index]];
    void reorderModules.mutateAsync(next.map((m) => m.id));
  }

  // Deleting the active module: select whichever module is now at the
  // same position (effectively "the next module"), or the previous one
  // if the deleted module was last - a "sensible adjacent module" rather
  // than leaving the selection pointing at something gone.
  function selectAdjacentAfterDelete(deletedModuleId: string) {
    const index = modules.findIndex((m) => m.id === deletedModuleId);
    if (index === -1) return;
    const remaining = modules.filter((m) => m.id !== deletedModuleId);
    if (remaining.length === 0) {
      setActiveModuleId(null);
      return;
    }
    setActiveModuleId(remaining[Math.min(index, remaining.length - 1)].id);
  }

  const activeIndex = activeModuleId ? modules.findIndex((m) => m.id === activeModuleId) : -1;
  const activeModule = activeIndex >= 0 ? modules[activeIndex] : null;

  return (
    <div className="flex flex-col gap-4">
      {modules.length === 0 && <p className="text-sm text-muted-foreground">This outline has no modules yet.</p>}
      {modules.length > 0 && (
        <ModuleTabList modules={modules} activeModuleId={activeModuleId} onSelect={setActiveModuleId} />
      )}
      {activeModule && (
        <div role="tabpanel" id={`module-panel-${activeModule.id}`} aria-labelledby={`module-tab-${activeModule.id}`}>
          <ModuleEditor
            courseId={courseId}
            module={activeModule}
            isFirst={activeIndex === 0}
            isLast={activeIndex === modules.length - 1}
            onMoveUp={() => moveModule(activeIndex, -1)}
            onMoveDown={() => moveModule(activeIndex, 1)}
            onBeforeDelete={() => selectAdjacentAfterDelete(activeModule.id)}
            moduleIndex={activeIndex}
          />
        </div>
      )}
      <AddModuleForm courseId={courseId} modules={modules} onAdded={setActiveModuleId} />
    </div>
  );
}

/**
 * UI cleanup (Task 10 follow-up): outline-level actions (Approve, version
 * history) now sit in a dedicated row right under the version/status line
 * - before the (potentially long) modules list - so the person never has
 * to scroll past the whole course just to approve it or look at history.
 * Nothing about the approve/waive/history logic itself changed; only
 * where it's rendered relative to OutlineModulesEditor.
 */
function OutlineVersionDetails({ courseId, version }: { courseId: string; version: OutlineVersion }) {
  const approveVersion = useApproveOutlineVersion(courseId, version.id);
  const waiveVersion = useWaiveOutlineVersion(courseId, version.id);
  const [actionError, setActionError] = useState<string | null>(null);

  const isStale = version.status === "stale";
  const isApprovedOrWaived = version.status === "approved" || version.status === "waived";
  // Semantic status mapping (visual-polish follow-up): `OutlineVersion.status`
  // reuses the full canonicalBriefStatusSchema, but this component only
  // ever distinctly renders approved/waived (success), stale (warning),
  // and in_review (subtle primary/purple, since that's the state a
  // generated-but-not-yet-approved outline is actually in while someone
  // is reviewing it) - every other value in that shared enum
  // (not_started/queued/running/etc.) isn't a state this file's own code
  // branches on anywhere else, so it stays in the muted "no distinct
  // treatment" bucket rather than inventing new badges for states this
  // panel doesn't otherwise surface.
  const isInReview = version.status === "in_review";

  async function handleApprove() {
    setActionError(null);
    try {
      await approveVersion.mutateAsync();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Could not approve this outline.");
    }
  }

  async function handleWaive() {
    setActionError(null);
    try {
      await waiveVersion.mutateAsync();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Could not waive staleness for this outline.");
    }
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <p className="text-sm font-medium">Version {version.version}</p>
        <Badge variant={isApprovedOrWaived ? "success" : isStale ? "warning" : isInReview ? "default" : "muted"}>
          {version.status}
        </Badge>
        {version.totalDuration != null && (
          <span className="text-xs text-muted-foreground">{version.totalDuration} min total</span>
        )}
      </div>

      {version.summary && <p className="text-sm text-muted-foreground">{version.summary}</p>}

      {isStale && (
        <div className="flex items-start gap-2 rounded-md border border-warning/30 bg-warning/10 px-3 py-2 text-sm text-warning">
          <IconAlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <div className="flex flex-col gap-2">
            <p>
              An upstream brief, research run, or strategy changed after this outline was approved, so it is no
              longer script-ready. Waive the staleness to proceed with it as-is, or re-run outline generation for a
              fresh version.
            </p>
            <Button size="sm" variant="outline" className="w-fit" disabled={waiveVersion.isPending} onClick={handleWaive}>
              {waiveVersion.isPending ? "Waiving..." : "Waive and keep this outline"}
            </Button>
          </div>
        </div>
      )}

      {actionError && <p className="text-sm text-danger">{actionError}</p>}

      <div className="flex flex-wrap items-center gap-3 border-b border-border pb-3">
        {!isApprovedOrWaived && !isStale && (
          <Button disabled={approveVersion.isPending} onClick={handleApprove}>
            {approveVersion.isPending ? "Approving..." : "Approve outline"}
          </Button>
        )}
        <OutlineVersionHistory courseId={courseId} currentVersionId={version.id} />
      </div>

      <QualityWarningsSummary courseId={courseId} versionId={version.id} />

      <OutlineModulesEditor courseId={courseId} version={version} />
    </div>
  );
}

/**
 * Course-level panel (lives in CourseDetailPage, not the lesson workspace):
 * drives Outline generation/approval and the full editable hierarchy of
 * modules/lessons/topics, each lesson linking into the lesson workspace
 * route. Models StrategyPanel.tsx's structure closely (useStartGeneration,
 * shared GenerationJobStatus, loading/empty/error/stale handling) for the
 * whole-outline generation/approve/waive flow; Task 10/11 add structured
 * editing (ModuleEditor/LessonEditor/TopicsEditor - all autosaved field
 * edits, never through the generation/credit pipeline), targeted
 * module/lesson regeneration (OutlineRegenerateDialog, which DOES go
 * through that pipeline, with an explicit quote/balance confirmation
 * step), review-state toggles, delete/add/reorder, impact previews before
 * a destructive action, quality-check warnings, and version history with
 * restore. UI cleanup (Task 10 follow-up): progressive disclosure via
 * collapse/expand on lessons (collapsed by default) and a single-active-
 * module navigation model (a compact "Module N" tablist shows exactly
 * one module's editor at a time, replacing one accordion card per
 * module), a compact quality-warnings summary, and outline-level actions
 * moved near the top - see ModuleEditor/ModuleTabList/OutlineModulesEditor/
 * LessonEditor/QualityWarningsSummary/OutlineVersionDetails doc comments
 * for specifics. No backend, data model, API, versioning, regeneration,
 * staleness, or approval behavior changed - this file only reorganizes
 * presentation.
 */
export function OutlineVersionPanel({ courseId }: { courseId: string }) {
  const queryClient = useQueryClient();
  const { data, isLoading, isError, isFetching } = useCurrentOutlineVersion(courseId);
  const generation = useStartGeneration(courseId, "outline", {
    onSucceeded: () => queryClient.invalidateQueries({ queryKey: currentOutlineVersionKey(courseId) }),
  });

  if (isLoading) {
    return <Skeleton className="h-32 w-full" />;
  }
  if (isError) {
    return <p className="text-sm text-danger">Could not load the outline.</p>;
  }

  const currentVersion = data?.outline ?? null;
  const isFinalizing = generation.job?.status === "succeeded" && (!currentVersion || isFetching);

  return (
    <Card>
      <CardHeader>
        <CardTitle>Outline</CardTitle>
        <CardDescription>
          Modules, lessons, and topics for the course. Approve the outline to unlock per-lesson script generation.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="outline"
            onClick={() => generation.start()}
            disabled={generation.isStarting || generation.isPolling}
          >
            <IconLayers className="h-4 w-4" /> {currentVersion ? "Re-run outline" : "Start outline generation"}
          </Button>
        </div>
        <GenerationJobStatus generation={generation} />

        {isFinalizing && <p className="text-sm text-muted-foreground">Finalizing your outline...</p>}

        {!currentVersion && !generation.isPolling && !isFinalizing && (
          <p className="text-sm text-muted-foreground">No outline generated yet.</p>
        )}

        {currentVersion && <OutlineVersionDetails courseId={courseId} version={currentVersion} />}
      </CardContent>
    </Card>
  );
}
