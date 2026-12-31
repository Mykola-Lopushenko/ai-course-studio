import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { motion, useReducedMotion } from "motion/react";
import { isEnglishCourseLanguage, type AudienceExpertiseLevel, type CourseDetail, type CourseIntakeDraft, type DestinationPlatform, type UpdateCourseIntakeInput } from "@ai-course-builder/shared";
import { AlertDialog } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import {
  IconArrowRight,
  IconCheckCircle,
  IconEdit,
  IconFileText,
  IconLibrary,
  IconLink,
  IconMic,
  IconMonitor,
  IconSave,
  IconSearch,
  IconSliders,
  IconUsers,
  IconVideo,
} from "@/components/icons";
import { cn } from "@/lib/utils";
import { useUnsavedChangesGuard } from "@/lib/navigationGuard";
import { useCompleteCourseIntake, useSaveCompletedIntake, useUpdateCourseIntake } from "@/hooks/useCourses";
import { CompletedIntakeBlocked } from "@/components/intake/CompletedIntakeBlocked";
import {
  buildCompletedIntakeState,
  describeCompletedIntakeFailure,
  describeLegacyIntakeFailure,
  resolveCompletedEditSession,
  type CompletedIntakeFailure,
} from "@/components/intake/completedIntakeModel";
import { Disclosure, Field, GroupHeader } from "@/components/intake/IntakeFormParts";
import { IntakeReview, formatLanguage } from "@/components/intake/IntakeReview";
import { IntakeActionBar } from "@/components/intake/IntakeActionBar";
import { IntakeLayout } from "@/components/intake/IntakeLayout";
import { IntakeNotice } from "@/components/intake/IntakeNotice";
import { IntakeStepper } from "@/components/intake/IntakeStepper";
import { deriveSaveStatus, type LastAttempt } from "@/components/intake/intakeSaveStatus";
import { ListField } from "@/components/intake/ListField";
import {
  AUDIENCE_EXPERTISE_OPTIONS,
  CUSTOM_TEACHING_STYLE,
  DESTINATION_PLATFORM_OPTIONS,
  REVIEW_STEP_INDEX,
  STEPS,
  TEACHING_STYLE_PRESETS,
  buildIntakePayload,
  columnsFromCourse,
  composeDraft,
  firstInvalidStep,
  intakeModeOf,
  persistedColumns,
  rowIdForIndex,
  rowsFromValues,
  snapshotOf,
  stepOfField,
  unsupportedClears,
  validateSavePayload,
  validateStepAt,
  type ColumnFields,
  type FieldErrors,
  type IntakeLists,
  type IntakeMode,
} from "@/components/intake/intakeModel";

/**
 * The Course Intake wizard: five steps (Basics, Audience & Goals, Style & Constraints, Research & Sources, Review) that
 * serve three situations on one route - a new course, an unfinished intake and edits to a finished one.
 *
 * COMPLETED-INTAKE EDITING (UX-3C.5A.5B, mode "edit"): everything is LOCAL until the one explicit "Save changes", which sends
 * a single revision-checked `PUT /intake/completed` (the revision the editor opened with, never a newer one) and navigates to
 * the Overview only after the backend confirms. Reconciling a diverged intake needs an explicit confirmation. The legacy
 * PATCH / complete endpoints are never used in this mode, not even as a fallback. The course is frozen at mount, so a
 * background refetch cannot change the draft or the revision; "Reload latest" is an explicit, confirmed action.
 *
 * PERSISTENCE for new / continue (unchanged): the draft is saved with `PATCH /intake` only when the user presses Next, Back or "Save for
 * later" - there is no autosave and moving between steps with the progress bar or an Edit button does not save. The final
 * action sends `POST /intake/complete` with the same body. Nothing is reported as saved, and nothing navigates, until the
 * request succeeds; on failure the typed values stay and the action can be retried. Saving never starts any AI work.
 */

type BusyAction = "next" | "back" | "save" | "complete";

const MODE_TITLE: Record<IntakeMode, string> = {
  new: "Set up your course",
  continue: "Continue setting up your course",
  edit: "Edit course details",
};

const FINAL_LABEL: Record<IntakeMode, { idle: string; pending: string }> = {
  new: { idle: "Finish setup", pending: "Finishing..." },
  continue: { idle: "Finish setup", pending: "Finishing..." },
  edit: { idle: "Save changes", pending: "Saving..." },
};

const FINAL_NOTE: Record<IntakeMode, string> = {
  new: "Finishing saves your answers and unlocks Brief, Research, Strategy and Outline.",
  continue: "Finishing saves your answers and unlocks Brief, Research, Strategy and Outline.",
  edit: "Saving updates your course details only. Brief, research and outline are not regenerated; whether they need updating is decided separately.",
};

const COMPLETE_FAILURE: Record<IntakeMode, string> = {
  new: "We couldn't finish your setup. Your answers are still here - please try again.",
  continue: "We couldn't finish your setup. Your answers are still here - please try again.",
  edit: "We couldn't save your changes. Your answers are still here - please try again.",
};

const SAVE_FAILURE = "We couldn't save your progress. Your answers are still here - please try again.";

/** Concise, honest descriptions and icons for the teaching-style tiles (display only; the stored value is the style's name). */
const STYLE_TILES: Record<string, { icon: typeof IconMic; hint: string }> = {
  Professional: { icon: IconFileText, hint: "Polished and precise" },
  Conversational: { icon: IconMic, hint: "Like talking it through" },
  Practical: { icon: IconSliders, hint: "Hands-on, example-led" },
  Academic: { icon: IconLibrary, hint: "Rigorous and structured" },
  Friendly: { icon: IconUsers, hint: "Warm and encouraging" },
  "Story-driven": { icon: IconVideo, hint: "Ideas told through stories" },
  [CUSTOM_TEACHING_STYLE]: { icon: IconEdit, hint: "Describe your own" },
};

const isPresetStyle = (value: string) => (TEACHING_STYLE_PRESETS as readonly string[]).includes(value);

export function CourseIntakeWizard({ course: liveCourse, onReloadLatest }: { course: CourseDetail; onReloadLatest?: () => Promise<boolean> }) {
  const navigate = useNavigate();
  const reduceMotion = useReducedMotion();
  // Fixed for the visit: saving flips the course's own state (a new course becomes "in progress"), but the page title
  // and actions must not change under the user mid-session.
  const [mode] = useState<IntakeMode>(() => intakeModeOf(liveCourse));
  // Editing a completed course works on the course AS LOADED: a later refetch must not change the draft's base or the revision.
  const [frozenCourse] = useState(liveCourse);
  const course = mode === "edit" ? frozenCourse : liveCourse;
  const [editSession] = useState(() => resolveCompletedEditSession(liveCourse));
  const [failure, setFailure] = useState<CompletedIntakeFailure | null>(null);
  const [confirmReconcile, setConfirmReconcile] = useState(false);
  const [confirmReload, setConfirmReload] = useState(false);
  const [reloading, setReloading] = useState(false);

  const [stepIndex, setStepIndex] = useState(0);
  const [visited, setVisited] = useState<ReadonlySet<number>>(() => new Set(course.intakeCompletedAt ? STEPS.map((_, index) => index) : [0]));
  const [draft, setDraft] = useState<CourseIntakeDraft>(course.intakeDraft ?? {});
  const [columns, setColumns] = useState<ColumnFields>(() => columnsFromCourse(course));
  // A stored language that is not English (legacy data) is displayed as stored; null means English (or not recorded).
  const storedLanguage = columns.language.trim();
  const legacyLanguage = storedLanguage !== "" && !isEnglishCourseLanguage(storedLanguage) ? formatLanguage(storedLanguage) : null;
  const [lists, setLists] = useState<IntakeLists>(() => ({
    learningOutcomes: rowsFromValues(course.intakeDraft?.audienceAndGoals?.learningOutcomes, 1),
    knownCompetitors: rowsFromValues(course.intakeDraft?.styleAndConstraints?.knownCompetitors, 0),
    sourceLinks: rowsFromValues(course.intakeDraft?.researchAndSources?.sourceLinks, 0),
  }));
  const [errors, setErrors] = useState<FieldErrors>({});
  const [actionError, setActionError] = useState<string | null>(null);
  // A safe next step offered with a refusal of the legacy writers (archived / already completed); never an automatic action.
  const [actionLinkLabel, setActionLinkLabel] = useState<string | null>(null);
  const [busy, setBusy] = useState<BusyAction | null>(null);
  // True only after a save request the backend CONFIRMED during this visit (drives the "All changes saved" status; see intakeSaveStatus.ts).
  const [confirmedSave, setConfirmedSave] = useState(false);
  // Synchronous: two clicks can arrive before `busy` has rendered.
  const busyRef = useRef(false);
  const mountedRef = useRef(true);
  // The one pending "focus this field" request (see `requestFieldFocus`).
  const focusFrame = useRef<number | null>(null);

  // Which teaching-style chip is selected is UI state derived from the saved text; only the text is ever persisted.
  const [teachingStyleMode, setTeachingStyleMode] = useState<string | undefined>(() => {
    const initial = course.intakeDraft?.styleAndConstraints?.teachingStyle;
    if (!initial) return undefined;
    return isPresetStyle(initial) ? initial : CUSTOM_TEACHING_STYLE;
  });
  // Remembers what was typed under "Custom" so switching to a preset and back does not lose it.
  const customStyleMemory = useRef(
    isPresetStyle(course.intakeDraft?.styleAndConstraints?.teachingStyle ?? "") ? "" : (course.intakeDraft?.styleAndConstraints?.teachingStyle ?? ""),
  );

  const updateIntake = useUpdateCourseIntake(course.id);
  const completeIntake = useCompleteCourseIntake(course.id);
  const saveCompleted = useSaveCompletedIntake(course.id);

  const fullDraft = useMemo(() => composeDraft(draft, lists, course.intakeDraft), [draft, lists, course.intakeDraft]);
  const basics = fullDraft.basics ?? {};
  const audience = fullDraft.audienceAndGoals ?? {};
  const style = fullDraft.styleAndConstraints ?? {};
  const research = fullDraft.researchAndSources ?? {};

  // Unsaved-change tracking: the typed state compared with what the server last accepted.
  const snapshot = useMemo(() => snapshotOf(columns, fullDraft), [columns, fullDraft]);
  const savedSnapshot = useRef(snapshot);
  const dirty = snapshot !== savedSnapshot.current;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      // A focus request that has not run yet must not outlive the wizard: it looks the element up by id in the whole
      // document, so it could otherwise move focus to an unrelated element that happens to share the id.
      cancelPendingFieldFocus();
    };
  }, []);

  // In-app navigation away from this page with unsent edits asks first (UX-3C.5A.5A): one shared router blocker and
  // dialog, registered here. A failed save never calls `release`, so the draft stays protected.
  const navigationGuard = useUnsavedChangesGuard(dirty);

  // Closing or reloading the tab with unsent edits asks first (the browser's own unload; the guard above covers
  // navigation inside the app).
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  // After the step changes, move focus to the new step's heading so keyboard and screen-reader users land on it.
  const headingRef = useRef<HTMLHeadingElement>(null);
  const firstRender = useRef(true);
  useEffect(() => {
    if (firstRender.current) {
      firstRender.current = false;
      return;
    }
    headingRef.current?.focus();
  }, [stepIndex]);

  function patchSection<K extends keyof CourseIntakeDraft>(section: K, values: NonNullable<CourseIntakeDraft[K]>, errorKey?: string) {
    setDraft((previous) => ({ ...previous, [section]: { ...previous[section], ...values } }) as CourseIntakeDraft);
    if (errorKey) clearError(errorKey);
  }

  function setColumn(values: Partial<ColumnFields>, errorKey?: string) {
    setColumns((previous) => ({ ...previous, ...values }));
    if (errorKey) clearError(errorKey);
  }

  function clearError(key: string) {
    setErrors((previous) => (key in previous ? Object.fromEntries(Object.entries(previous).filter(([errorKey]) => errorKey !== key)) : previous));
  }

  function setList(key: keyof IntakeLists, rows: IntakeLists[keyof IntakeLists]) {
    setLists((previous) => ({ ...previous, [key]: rows }));
    setErrors((previous) => {
      const next = Object.fromEntries(Object.entries(previous).filter(([errorKey]) => errorKey !== key && !errorKey.startsWith(`${key}.`)));
      return Object.keys(next).length === Object.keys(previous).length ? previous : next;
    });
  }

  function selectTeachingStylePreset(preset: string) {
    if (teachingStyleMode === CUSTOM_TEACHING_STYLE) customStyleMemory.current = style.teachingStyle ?? customStyleMemory.current;
    setTeachingStyleMode(preset);
    patchSection("styleAndConstraints", { teachingStyle: preset }, "teachingStyle");
  }

  function selectCustomTeachingStyle() {
    setTeachingStyleMode(CUSTOM_TEACHING_STYLE);
    // Restore the earlier custom text; with none, leave the current value as the starting point - never discard what is saved.
    if (customStyleMemory.current && isPresetStyle(style.teachingStyle ?? "")) {
      patchSection("styleAndConstraints", { teachingStyle: customStyleMemory.current });
    }
  }

  /** Focuses a field once the step has rendered it (it may not be mounted yet). One request at a time; see `goTo`. */
  function requestFieldFocus(id: string | undefined) {
    cancelPendingFieldFocus();
    if (!id) return;
    focusFrame.current = requestAnimationFrame(() => {
      focusFrame.current = null;
      document.getElementById(id)?.focus();
    });
  }

  function cancelPendingFieldFocus() {
    if (focusFrame.current === null) return;
    cancelAnimationFrame(focusFrame.current);
    focusFrame.current = null;
  }

  function goTo(index: number) {
    // Moving on (or back) answers any earlier "focus the invalid field" request: the heading takes focus instead.
    cancelPendingFieldFocus();
    setErrors({});
    setActionError(null);
    setActionLinkLabel(null);
    setVisited((previous) => new Set(previous).add(index));
    setStepIndex(index);
  }

  /** Step changes made by the user (progress bar, review "Edit"): ignored while a request is in flight. */
  function selectStep(index: number) {
    if (busyRef.current) return;
    goTo(index);
  }

  /** Shows validation problems, taking the user to the step that owns the first one. */
  function showProblems(problems: FieldErrors) {
    const first = Object.keys(problems)[0];
    setErrors(problems);
    if (!first) return;
    const target = stepOfField(first);
    if (target !== stepIndex) {
      setVisited((previous) => new Set(previous).add(target));
      setStepIndex(target);
    }
    requestFieldFocus(rowFocusId(first));
  }

  function rowFocusId(key: string): string {
    const match = /^(sourceLinks|knownCompetitors|learningOutcomes)\.(\d+)$/.exec(key);
    if (!match) return key;
    const rows = lists[match[1] as keyof IntakeLists];
    const rowId = rowIdForIndex(rows, Number(match[2]));
    return rowId ? (rows[0]?.id === rowId ? match[1]! : `${match[1]}-${rowId}`) : match[1]!;
  }

  /** Runs one persistence action at a time. A failure keeps every typed value and shows `failureMessage`. */
  async function run(action: BusyAction, failureMessage: string, work: () => Promise<void>) {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(action);
    setActionError(null);
    setActionLinkLabel(null);
    try {
      await work();
    } catch (error) {
      const refused = describeLegacyIntakeFailure(error);
      if (mountedRef.current) {
        setActionError(refused?.message ?? failureMessage);
        setActionLinkLabel(refused?.linkLabel ?? null);
      }
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setBusy(null);
    }
  }

  /**
   * The request body for a save, or `null` (nothing is sent) when the endpoint would refuse it: the reason is then shown next
   * to its field. This runs BEFORE the action starts, so the form is still editable and the field can take focus.
   */
  function preparePayload(): UpdateCourseIntakeInput | null {
    const payload = buildIntakePayload(columns, fullDraft, course);
    const unsupported = unsupportedClears(columns, course);
    const rejected = validateSavePayload(payload);
    if (!unsupported && !rejected) return payload;
    showProblems({ ...unsupported, ...rejected });
    return null;
  }

  /** What was sent is what is marked saved: `columns` and `fullDraft` are the values `payload` was built from. */
  function markSaved(saved: CourseDetail) {
    savedSnapshot.current = snapshotOf(persistedColumns(columns, saved), fullDraft);
  }

  async function saveDraft(payload: UpdateCourseIntakeInput) {
    const { course: saved } = await updateIntake.mutateAsync(payload);
    markSaved(saved);
    if (mountedRef.current) setConfirmedSave(true);
  }

  function handleNext() {
    if (busyRef.current) return;
    const stepErrors = validateStepAt(stepIndex, columns, fullDraft);
    if (stepErrors) {
      showProblems(stepErrors);
      return;
    }
    if (mode === "edit") {
      goTo(stepIndex + 1);
      return;
    }
    const payload = preparePayload();
    if (!payload) return;
    void run("next", SAVE_FAILURE, async () => {
      await saveDraft(payload);
      goTo(stepIndex + 1);
    });
  }

  function handleBack() {
    if (busyRef.current) return;
    if (mode === "edit") {
      goTo(stepIndex - 1);
      return;
    }
    const payload = preparePayload();
    if (!payload) return;
    void run("back", SAVE_FAILURE, async () => {
      await saveDraft(payload);
      goTo(stepIndex - 1);
    });
  }

  function handleSaveForLater() {
    if (busyRef.current) return;
    const payload = preparePayload();
    if (!payload) return;
    void run("save", SAVE_FAILURE, async () => {
      await saveDraft(payload);
      // The user may have left through the app's own navigation while this was pending: do not drag them back.
      if (mountedRef.current) {
        navigationGuard.release();
        navigate("/app/courses");
      }
    });
  }

  /** Edit mode, step 1: validate the WHOLE submission locally, then save (or ask to confirm a reconcile). Sends nothing if invalid. */
  function handleSaveChanges() {
    if (busyRef.current || editSession.status !== "ready") return;
    const invalid = firstInvalidStep(columns, fullDraft);
    if (invalid) {
      showProblems(invalid.errors);
      return;
    }
    const built = buildCompletedIntakeState(columns, fullDraft);
    if (!built.ok) {
      showProblems(built.errors);
      return;
    }
    if (editSession.mutation === "reconcile") {
      setConfirmReconcile(true);
      return;
    }
    void submitCompleted();
  }

  /** Edit mode, step 2: exactly one PUT with the original revision. Never retried, never switches mode, never uses a legacy endpoint. */
  async function submitCompleted() {
    if (busyRef.current || editSession.status !== "ready") return;
    const built = buildCompletedIntakeState(columns, fullDraft);
    if (!built.ok) {
      showProblems(built.errors);
      return;
    }
    busyRef.current = true;
    setBusy("complete");
    setActionError(null);
    setFailure(null);
    try {
      const result = await saveCompleted.mutateAsync({ baseRevision: editSession.baseRevision, mode: editSession.mutation, state: built.state });
      // "saved", "reconciled" and "unchanged" are all confirmed successes.
      markSaved(result.course);
      if (mountedRef.current) {
        navigationGuard.release();
        navigate(`/app/courses/${course.id}`, { state: { intakeSaveOutcome: result.outcome } });
      }
    } catch (error) {
      if (mountedRef.current) setFailure(describeCompletedIntakeFailure(error));
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setBusy(null);
    }
  }

  function requestReload() {
    if (busyRef.current || !onReloadLatest) return;
    if (dirty) setConfirmReload(true);
    else void reloadLatest();
  }

  /** Replaces the editor with the authoritative latest data (the page refetches and remounts it). Nothing is merged. */
  async function reloadLatest() {
    if (!onReloadLatest || busyRef.current) return;
    setConfirmReload(false);
    setReloading(true);
    try {
      const ok = await onReloadLatest();
      if (!ok && mountedRef.current) {
        setFailure({ kind: "reload_failed", canReload: true, message: "We couldn't load the latest version. Your edits are still here - please try again." });
      }
    } catch {
      if (mountedRef.current) {
        setFailure({ kind: "reload_failed", canReload: true, message: "We couldn't load the latest version. Your edits are still here - please try again." });
      }
    } finally {
      if (mountedRef.current) setReloading(false);
    }
  }

  function handleComplete() {
    if (mode === "edit") {
      handleSaveChanges();
      return;
    }
    if (busyRef.current) return;
    const invalid = firstInvalidStep(columns, fullDraft);
    if (invalid) {
      showProblems(invalid.errors);
      return;
    }
    const payload = preparePayload();
    if (!payload) return;
    void run("complete", COMPLETE_FAILURE[mode], async () => {
      const { course: saved } = await completeIntake.mutateAsync(payload);
      markSaved(saved);
      if (mountedRef.current) {
        navigationGuard.release();
        navigate(`/app/courses/${course.id}`);
      }
    });
  }

  const err = (key: string) => errors[key];
  const completed = STEPS.map((_, index) => index < REVIEW_STEP_INDEX && visited.has(index) && validateStepAt(index, columns, fullDraft) === null);
  const pending = busy !== null;
  const hasError = (...keys: string[]) => keys.some((key) => Object.keys(errors).some((errorKey) => errorKey === key || errorKey.startsWith(`${key}.`)));
  const hasValue = (...values: unknown[]) => values.some((value) => (Array.isArray(value) ? value.length > 0 : typeof value === "string" ? value !== "" : Boolean(value)));
  const step = STEPS[stepIndex]!;
  const isReview = stepIndex === REVIEW_STEP_INDEX;
  const linkRowErrors = Object.fromEntries(
    Object.entries(errors)
      .filter(([key]) => key.startsWith("sourceLinks."))
      .flatMap(([key, message]) => {
        const id = rowIdForIndex(lists.sourceLinks, Number(key.split(".")[1]));
        return id ? [[id, message] as const] : [];
      }),
  );

  // Fail closed: an editor is never shown for a completed course whose revision, state or archive status does not allow a save.
  if (mode === "edit" && editSession.status !== "ready") {
    return <CompletedIntakeBlocked session={editSession} courseId={course.id} />;
  }
  const reconciling = mode === "edit" && editSession.status === "ready" && editSession.mutation === "reconcile";

  const lastAttempt: LastAttempt =
    actionError !== null ? "failed" : failure === null || failure.kind === "reload_failed" ? "none" : failure.kind === "uncertain" ? "unconfirmed" : "failed";
  const saveStatus = deriveSaveStatus({ mode, busy: pending, dirty, confirmedSave, lastAttempt });
  const reviewReadiness = isReview
    ? firstInvalidStep(columns, fullDraft) === null
      ? { complete: true, text: "All required details are filled in." }
      : { complete: false, text: "Some required details are missing. Use Edit on a section to complete them." }
    : undefined;

  return (
    <>
      <IntakeLayout
        title={MODE_TITLE[mode]}
        courseTitle={course.title}
        stepper={<IntakeStepper currentIndex={stepIndex} completed={completed} disabled={pending} onSelect={selectStep} />}
        progress={{ done: completed.filter((done, index) => done && index !== stepIndex).length, total: REVIEW_STEP_INDEX }}
      >
      <div className="flex flex-col gap-8 px-5 py-7 sm:px-10 sm:py-10 [&_button]:scroll-mb-40 [&_input]:scroll-mb-40 [&_select]:scroll-mb-40 [&_textarea]:scroll-mb-40">
        {reconciling && (
          <IntakeNotice tone="warning">
            The details shown here are this course&apos;s current details, but they don&apos;t match the last confirmed version used by Brief, Research and
            Outline. When you save, you&apos;ll be asked to confirm the details you want to keep. Nothing is changed until you do.
          </IntakeNotice>
        )}
        {mode === "edit" && !isReview && <IntakeNotice tone="info">{FINAL_NOTE.edit}</IntakeNotice>}

      <motion.section
        key={stepIndex}
        aria-labelledby="intake-step-heading"
        initial={reduceMotion ? false : { opacity: 0, y: 6 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: reduceMotion ? 0 : 0.15 }}
        className="flex flex-col gap-7"
      >
        <div className="flex flex-col gap-2.5">
          <p data-testid="intake-step-eyebrow" className="text-[13px] font-semibold uppercase tracking-[0.12em] text-primary">
            Step {stepIndex + 1} of {STEPS.length}
          </p>
          <h2 id="intake-step-heading" ref={headingRef} tabIndex={-1} className="scroll-mt-28 text-[22px] font-semibold leading-snug tracking-tight focus:outline-none sm:text-[30px]">
            {step.label}
          </h2>
          <p className="max-w-[60ch] text-[16px] leading-[1.7] text-foreground-secondary">{step.description}</p>
          {stepIndex < 3 && (
            <p className="text-[14px] text-muted-foreground">
              <span className="text-danger" aria-hidden="true">
                *
              </span>{" "}
              Required
            </p>
          )}
        </div>

        {/* Locked while a save is in flight: a value typed meanwhile could be navigated away from before it was ever sent. */}
        <fieldset disabled={pending} className="m-0 flex min-w-0 flex-col gap-6 border-0 p-0">
          {stepIndex === 0 && (
            <div className="flex flex-col gap-7">
              <GroupHeader first icon={<IconFileText />} title="About the course" description="A clear name and a short summary of what it covers." />
              <Field id="title" label="Course title" required error={err("title")}>
                <Input className="text-[16px]" value={columns.title} onChange={(event) => setColumn({ title: event.target.value }, "title")} />
              </Field>
              <Field id="description" label="Description" required error={err("description")} helper="A short summary of what the course covers.">
                <Textarea className="text-[16px]" value={columns.description} onChange={(event) => setColumn({ description: event.target.value }, "description")} />
              </Field>
              <GroupHeader icon={<IconMonitor />} title="Delivery" description="Language, length and where the course will live." />
              <div className="grid grid-cols-1 gap-6 md:grid-cols-3">
                {/* R5.FIX (approved English-only decision): the language is a read-only value, never an input. It is not part of any request body. */}
                <Field
                  id="language"
                  label="Language"
                  error={err("language")}
                  helper={
                    legacyLanguage === null
                      ? "English is the only supported course language right now."
                      : "This course was created in another language. It is kept as it is, but English is the only language that can be generated right now."
                  }
                >
                  {/* <output> is a labelable, non-editable element: the label names it, and it cannot be typed into. A course stored in another language shows that
                      language truthfully - it is never relabelled "English". */}
                  <output data-testid="course-language" aria-live="off" className="flex min-h-[2.75rem] items-center rounded-md border border-border bg-muted/40 px-3 text-[16px] text-foreground">
                    {legacyLanguage ?? "English"}
                  </output>
                </Field>
                <Field id="estimatedLengthHours" label="Target length (hours)" required error={err("estimatedLengthHours")}>
                  <Input
                    className="text-[16px]"
                    type="number"
                    inputMode="numeric"
                    min={1}
                    step={1}
                    value={columns.estimatedLengthHours ?? ""}
                    onChange={(event) => setColumn({ estimatedLengthHours: event.target.value ? Number(event.target.value) : undefined }, "estimatedLengthHours")}
                  />
                </Field>
              <Field id="destinationPlatform" label="Destination platform" required error={err("destinationPlatform")}>
                <Select
                  className="text-[16px]"
                  value={columns.destinationPlatform ?? ""}
                  onChange={(event) => setColumn({ destinationPlatform: (event.target.value || undefined) as DestinationPlatform | undefined }, "destinationPlatform")}
                >
                  <option value="" disabled>
                    Choose a platform
                  </option>
                  {DESTINATION_PLATFORM_OPTIONS.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </Select>
              </Field>
              </div>
              {columns.destinationPlatform === "other" && (
                <Field id="destinationPlatformOther" label="Which platform?" required error={err("destinationPlatformOther")}>
                  <Input
                    className="text-[16px]"
                    value={basics.destinationPlatformOther ?? ""}
                    onChange={(event) => patchSection("basics", { destinationPlatformOther: event.target.value }, "destinationPlatformOther")}
                  />
                </Field>
              )}
              <Disclosure title="Optional details" defaultOpen={hasValue(columns.format)} forceOpen={hasError("format")}>
                <Field id="format" label="Format" error={err("format")} helper="For example video course, cohort or self-paced text.">
                  <Input className="text-[16px]" value={columns.format} onChange={(event) => setColumn({ format: event.target.value }, "format")} />
                </Field>
              </Disclosure>
            </div>
          )}

          {stepIndex === 1 && (
            <div className="flex flex-col gap-7">
              <GroupHeader first icon={<IconUsers />} title="Your audience" description="Who the course is for and how much they already know." />
              <Field id="targetAudience" label="Target audience" required error={err("targetAudience")} helper="Who is this course for?">
                <Textarea className="text-[16px]" value={columns.targetAudience} onChange={(event) => setColumn({ targetAudience: event.target.value }, "targetAudience")} />
              </Field>
              <Field id="audienceExpertiseLevel" label="Audience expertise level" required error={err("audienceExpertiseLevel")}>
                <Select
                  className="text-[16px]"
                  value={audience.audienceExpertiseLevel ?? ""}
                  onChange={(event) =>
                    patchSection("audienceAndGoals", { audienceExpertiseLevel: (event.target.value || undefined) as AudienceExpertiseLevel | undefined }, "audienceExpertiseLevel")
                  }
                >
                  <option value="" disabled>
                    Choose a level
                  </option>
                  {AUDIENCE_EXPERTISE_OPTIONS.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </Select>
              </Field>
              <GroupHeader icon={<IconCheckCircle />} title="What they will achieve" description="One clear outcome per line. Press Enter to add the next one." />
              <ListField
                id="learningOutcomes"
                label="Learning outcomes"
                itemLabel="learning outcome"
                numbered
                multiline
                required
                minRows={1}
                rows={lists.learningOutcomes}
                onChange={(rows) => setList("learningOutcomes", rows)}
                helper="What should a learner be able to do afterward?"
                error={err("learningOutcomes")}
                addLabel="Add another outcome"
              />
              <Disclosure title="Optional details" defaultOpen={hasValue(audience.commercialGoal)} forceOpen={hasError("commercialGoal")}>
                <Field id="commercialGoal" label="Commercial goal" error={err("commercialGoal")} helper="For example grow an email list or sell a premium course.">
                  <Input className="text-[16px]" value={audience.commercialGoal ?? ""} onChange={(event) => patchSection("audienceAndGoals", { commercialGoal: event.target.value }, "commercialGoal")} />
                </Field>
              </Disclosure>
            </div>
          )}

          {stepIndex === 2 && (
            <div className="flex flex-col gap-7">
              <GroupHeader first icon={<IconSliders />} title="Voice and approach" description="Choose the tone the course should take." />
              <div className="flex flex-col gap-3">
                <p id="teaching-style-label" className="flex items-center gap-1 text-[15px] font-semibold leading-snug">
                  Teaching style
                  <span className="text-danger" aria-hidden="true">
                    *
                  </span>
                </p>
                <div
                  role="group"
                  aria-labelledby="teaching-style-label"
                  id={teachingStyleMode === CUSTOM_TEACHING_STYLE ? undefined : "teachingStyle"}
                  tabIndex={teachingStyleMode === CUSTOM_TEACHING_STYLE ? undefined : -1}
                  className="grid grid-cols-1 gap-3 focus:outline-none sm:grid-cols-2 xl:grid-cols-3"
                >
                  {[...TEACHING_STYLE_PRESETS, CUSTOM_TEACHING_STYLE].map((option) => {
                    const selected = teachingStyleMode === option;
                    const Icon = STYLE_TILES[option]?.icon ?? IconEdit;
                    return (
                      <button
                        key={option}
                        type="button"
                        aria-pressed={selected}
                        aria-label={option}
                        aria-describedby={`style-tile-${option}`}
                        onClick={() => (option === CUSTOM_TEACHING_STYLE ? selectCustomTeachingStyle() : selectTeachingStylePreset(option))}
                        className={cn(
                          "group flex min-h-[4.25rem] items-center gap-3 rounded-xl border p-3.5 text-left transition-colors motion-reduce:transition-none",
                          "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2",
                          selected
                            ? "border-primary bg-primary/10 ring-1 ring-inset ring-primary"
                            : "border-border-control bg-muted/30 hover:border-primary/50 hover:bg-interactive/60",
                        )}
                      >
                        <span
                          aria-hidden="true"
                          className={cn(
                            "flex h-9 w-9 shrink-0 items-center justify-center rounded-lg transition-colors motion-reduce:transition-none",
                            selected ? "bg-primary text-primary-foreground" : "bg-interactive text-muted-foreground group-hover:text-foreground",
                          )}
                        >
                          <Icon className="h-[18px] w-[18px]" />
                        </span>
                        <span className="flex min-w-0 flex-1 flex-col">
                          <span aria-hidden="true" className="truncate text-[15px] font-semibold leading-snug">
                            {option}
                          </span>
                          <span id={`style-tile-${option}`} className="text-[13px] leading-snug text-muted-foreground">
                            {STYLE_TILES[option]?.hint ?? ""}
                          </span>
                        </span>
                        {selected && <IconCheckCircle aria-hidden="true" className="h-5 w-5 shrink-0 text-primary" />}
                      </button>
                    );
                  })}
                </div>
                {teachingStyleMode === CUSTOM_TEACHING_STYLE && (
                  <Field id="teachingStyle" label="Describe the style" required error={err("teachingStyle")}>
                    <Input className="text-[16px]" value={style.teachingStyle ?? ""} onChange={(event) => patchSection("styleAndConstraints", { teachingStyle: event.target.value }, "teachingStyle")} />
                  </Field>
                )}
                {teachingStyleMode !== CUSTOM_TEACHING_STYLE && err("teachingStyle") && (
                  <p id="teachingStyle-error" className="text-[14px] font-medium text-danger">
                    {err("teachingStyle")}
                  </p>
                )}
              </div>
              <Disclosure
                title="Optional details"
                defaultOpen={hasValue(style.constraints, style.prohibitedContent, style.knownCompetitors, style.userInstructions)}
                forceOpen={hasError("constraints", "prohibitedContent", "knownCompetitors", "userInstructions")}
              >
                <Field id="constraints" label="Constraints" error={err("constraints")} helper="Limits the course should respect.">
                  <Textarea className="text-[16px]" value={style.constraints ?? ""} onChange={(event) => patchSection("styleAndConstraints", { constraints: event.target.value }, "constraints")} />
                </Field>
                <Field id="prohibitedContent" label="Prohibited content" error={err("prohibitedContent")} helper="Topics or wording to avoid.">
                  <Textarea className="text-[16px]" value={style.prohibitedContent ?? ""} onChange={(event) => patchSection("styleAndConstraints", { prohibitedContent: event.target.value }, "prohibitedContent")} />
                </Field>
                <ListField
                  id="knownCompetitors"
                  label="Known competitors"
                  itemLabel="competitor"
                  rows={lists.knownCompetitors}
                  onChange={(rows) => setList("knownCompetitors", rows)}
                  helper="Courses or creators you want the research to look at."
                  addLabel="Add competitor"
                />
                <Field id="userInstructions" label="Anything else the AI should know?" error={err("userInstructions")}>
                  <Textarea className="text-[16px]" value={style.userInstructions ?? ""} onChange={(event) => patchSection("styleAndConstraints", { userInstructions: event.target.value }, "userInstructions")} />
                </Field>
              </Disclosure>
            </div>
          )}

          {stepIndex === 3 && (
            <div className="flex flex-col gap-6">
              <GroupHeader first icon={<IconLibrary />} title="Research" description="An optional preference saved with your course details." />
              <label
                className={cn(
                  "flex min-h-[4.5rem] cursor-pointer items-center gap-4 rounded-xl border p-4 transition-colors motion-reduce:transition-none has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring has-[:focus-visible]:ring-offset-2",
                  research.includeMarketResearch ? "border-primary bg-primary/10 ring-1 ring-inset ring-primary" : "border-border-control bg-muted/30 hover:border-primary/50 hover:bg-interactive/60",
                )}
              >
                <span
                  aria-hidden="true"
                  className={cn("flex h-10 w-10 shrink-0 items-center justify-center rounded-lg", research.includeMarketResearch ? "bg-primary text-primary-foreground" : "bg-interactive text-muted-foreground")}
                >
                  <IconSearch className="h-5 w-5" />
                </span>
                <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span id="research-option-title" className="text-[16px] font-semibold leading-snug">
                    Include market &amp; competitor research
                  </span>
                  <span id="research-option-hint" className="text-[14px] leading-relaxed text-muted-foreground">
                    A preference saved with your course details. Finishing setup does not start research or use credits.
                  </span>
                </span>
                {/* A native checkbox, drawn with theme tokens: the input keeps its semantics, keyboard use and name; the mark is decoration. */}
                <span className="relative flex h-6 w-6 shrink-0">
                  <input
                    type="checkbox"
                    aria-labelledby="research-option-title"
                    aria-describedby="research-option-hint"
                    className="peer h-6 w-6 cursor-pointer appearance-none rounded-md border border-border-control bg-input transition-colors checked:border-primary checked:bg-primary hover:border-primary/70 disabled:cursor-not-allowed disabled:opacity-60 motion-reduce:transition-none"
                    checked={research.includeMarketResearch ?? false}
                    onChange={(event) => patchSection("researchAndSources", { includeMarketResearch: event.target.checked })}
                  />
                  <svg
                    aria-hidden="true"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="3"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    className="pointer-events-none absolute inset-0 m-auto h-4 w-4 text-primary-foreground opacity-0 transition-opacity peer-checked:opacity-100 motion-reduce:transition-none"
                  >
                    <path d="M5 12.5l4.5 4.5L19 7" />
                  </svg>
                </span>
              </label>
              <GroupHeader icon={<IconLink />} title="Your own sources" description="Optional links and notes to keep with the course." />
              <Disclosure
                title="Reference links and notes"
                defaultOpen={hasValue(research.sourceLinks, research.sourceNotes)}
                forceOpen={hasError("sourceLinks", "sourceNotes")}
              >
                <p className="text-[14px] leading-relaxed text-muted-foreground">To add files, web pages or notes the AI should read, use Sources &amp; materials in Setup after you finish.</p>
                <ListField
                  id="sourceLinks"
                  label="Reference links"
                  itemLabel="link"
                  inputType="url"
                  placeholder="https://..."
                  rows={lists.sourceLinks}
                  rowErrors={linkRowErrors}
                  onChange={(rows) => setList("sourceLinks", rows)}
                  addLabel="Add link"
                />
                <Field id="sourceNotes" label="Notes" error={err("sourceNotes")}>
                  <Textarea className="text-[16px]" value={research.sourceNotes ?? ""} onChange={(event) => patchSection("researchAndSources", { sourceNotes: event.target.value }, "sourceNotes")} />
                </Field>
              </Disclosure>
            </div>
          )}

          {isReview && <IntakeReview columns={columns} draft={fullDraft} onEdit={selectStep} readiness={reviewReadiness} />}
        </fieldset>
      </motion.section>

      </div>

      <IntakeActionBar
        status={saveStatus}
        note={isReview ? FINAL_NOTE[mode] : undefined}
        alerts={
          actionError || failure ? (
            <>
              {actionError && (
                <IntakeNotice tone="danger" role="alert">
                  {actionError}
                  {actionLinkLabel && (
                    <>
                      {" "}
                      <Link to={`/app/courses/${course.id}`} className="font-medium underline">
                        {actionLinkLabel}
                      </Link>
                    </>
                  )}
                </IntakeNotice>
              )}
              {failure && (
                <IntakeNotice
                  tone="danger"
                  role="alert"
                  actions={
                    failure.canReload && onReloadLatest ? (
                      <div>
                        <Button type="button" variant="outline" loading={reloading} disabled={pending || reloading} onClick={requestReload}>
                          Reload latest
                        </Button>
                      </div>
                    ) : undefined
                  }
                >
                  {failure.message}
                </IntakeNotice>
              )}
            </>
          ) : undefined
        }
        back={
          stepIndex > 0 ? (
            <Button type="button" variant="outline" loading={busy === "back"} disabled={pending && busy !== "back"} onClick={handleBack} className="w-full sm:w-auto">
              {busy !== "back" && <IconArrowRight aria-hidden="true" className="h-4 w-4 rotate-180" />}
              {busy === "back" ? "Saving..." : "Back"}
            </Button>
          ) : undefined
        }
        secondary={
          mode === "edit" ? (
            <Button type="button" variant="ghost" disabled={pending} onClick={() => navigate(`/app/courses/${course.id}/setup`)} className="w-full sm:w-auto">
              Cancel
            </Button>
          ) : (
            <Button type="button" variant="ghost" loading={busy === "save"} disabled={pending && busy !== "save"} onClick={handleSaveForLater} className="w-full sm:w-auto">
              {busy !== "save" && <IconSave aria-hidden="true" className="h-4 w-4" />}
              {busy === "save" ? "Saving..." : "Save for later"}
            </Button>
          )
        }
        primary={
          !isReview ? (
            <Button type="button" size="lg" loading={busy === "next"} disabled={pending && busy !== "next"} onClick={handleNext} className="w-full sm:w-auto">
              {busy === "next" ? "Saving..." : "Next"}
              {busy !== "next" && <IconArrowRight aria-hidden="true" className="h-4 w-4" />}
            </Button>
          ) : (
            <Button type="button" size="lg" loading={busy === "complete"} disabled={pending && busy !== "complete"} onClick={handleComplete} className="w-full sm:w-auto">
              {busy === "complete" ? FINAL_LABEL[mode].pending : FINAL_LABEL[mode].idle}
            </Button>
          )
        }
      />
      </IntakeLayout>
      <AlertDialog
        open={confirmReconcile}
        onOpenChange={(open) => {
          if (!open) setConfirmReconcile(false);
        }}
        title="Confirm these course details?"
        description="The details you're saving don't match the last confirmed version used by Brief, Research and Outline. Saving makes what you see here the confirmed version. Brief, research and outline are not regenerated."
        confirmLabel="Confirm and save"
        cancelLabel="Go back"
        onConfirm={() => {
          setConfirmReconcile(false);
          void submitCompleted();
        }}
      />
      <AlertDialog
        open={confirmReload}
        onOpenChange={(open) => {
          if (!open) setConfirmReload(false);
        }}
        title="Reload the latest version?"
        description="Reloading replaces your edits with the latest saved details. Your current edits will be lost."
        confirmLabel="Reload latest"
        cancelLabel="Stay"
        destructive
        onConfirm={() => void reloadLatest()}
      />
    </>
  );
}
