import { useEffect, useState } from "react";
import { IconCheckCircle } from "@/components/icons";
import { cn } from "@/lib/utils";
import { STEPS } from "./intakeModel";
import { IntakeStepperMobile } from "./IntakeStepperMobile";

export interface IntakeStepperProps {
  currentIndex: number;
  /** Per step: its answers are valid AND the step was visited. Derived from real state by the caller. */
  completed: boolean[];
  disabled?: boolean;
  onSelect: (index: number) => void;
}

/**
 * Three presentations of the SAME step list (one is rendered at a time, so a screen reader never meets two sets of step buttons):
 * `compact` below 640px (the expandable list), `horizontal` from 640px, `rail` (vertical, beside the panel) from 1024px.
 * Every variant exposes the same names and states ("Step 2 of 5: Audience, completed") and the same `aria-current`.
 */
export type StepperLayout = "compact" | "horizontal" | "rail";
const NARROW_QUERY = "(max-width: 639px)";
const RAIL_QUERY = "(min-width: 1024px)";

function layoutNow(): StepperLayout {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return "horizontal";
  if (window.matchMedia(NARROW_QUERY).matches) return "compact";
  return window.matchMedia(RAIL_QUERY).matches ? "rail" : "horizontal";
}

/** Without `matchMedia` (older environments, jsdom) the horizontal Stepper is used. */
function useStepperLayout(): StepperLayout {
  const [layout, setLayout] = useState<StepperLayout>(layoutNow);
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const queries = [window.matchMedia(NARROW_QUERY), window.matchMedia(RAIL_QUERY)];
    const update = () => setLayout(layoutNow());
    update();
    for (const query of queries) query.addEventListener("change", update);
    return () => {
      for (const query of queries) query.removeEventListener("change", update);
    };
  }, []);
  return layout;
}

/** The Stepper: the expandable list on narrow screens, otherwise the labelled steps (horizontal, or a vertical rail from 1024px). */
export function IntakeStepper(props: IntakeStepperProps) {
  const layout = useStepperLayout();
  return layout === "compact" ? <IntakeStepperMobile {...props} /> : <IntakeStepperSteps {...props} layout={layout} />;
}

/**
 * The short status line under a step's name. It only restates what the step button already says (its accessible name is unchanged):
 * "In progress" for the current step, "Complete" for a visited step whose answers are valid, "To do" otherwise. The Research step has no required
 * answers, so a visit alone makes it valid; its line says "Optional · reviewed" instead of claiming it was completed.
 */
export function stepStatusText(index: number, state: "current" | "completed" | "not completed"): string {
  if (state === "current") return "In progress";
  if (state === "completed") return STEPS[index]!.key === "research" ? "Optional · reviewed" : "Complete";
  return STEPS[index]!.key === "review" ? "Final check" : "To do";
}

/**
 * The labelled steps, as an onboarding timeline. Every step is a button inside a labelled list; the current one carries `aria-current="step"` and each
 * step's accessible name says its position and state. The three states are distinct at a glance: the current step is a filled, haloed marker with a
 * tinted row; a completed step has a success-tinted marker, a check and a green connector; an upcoming step is a quiet outlined marker. Hovering an
 * upcoming step only lightens its row - it never takes on the current step's fill, halo or weight. A number is never replaced by a check.
 * Colours are semantic tokens only.
 */
function IntakeStepperSteps({ currentIndex, completed, disabled, onSelect, layout }: IntakeStepperProps & { layout: "horizontal" | "rail" }) {
  const current = STEPS[currentIndex]!;
  const rail = layout === "rail";
  return (
    <nav aria-label="Intake progress" className="flex flex-col gap-2">
      <p className="text-[14px] font-medium text-muted-foreground sm:hidden" aria-hidden="true">
        Step {currentIndex + 1} of {STEPS.length} · {current.short}
      </p>
      <ol className={cn(rail ? "flex flex-col" : "flex items-start")}>
        {STEPS.map((step, index) => {
          const isCurrent = index === currentIndex;
          const isDone = completed[index] === true && !isCurrent;
          const state = isCurrent ? "current" : isDone ? "completed" : "not completed";
          const last = index === STEPS.length - 1;
          return (
            <li key={step.key} className={cn("relative", rail ? "w-full" : cn("flex min-w-0 items-start", last ? "flex-none" : "flex-1"))}>
              {rail && !last && (
                <span aria-hidden="true" data-connector className={cn("absolute left-[25px] top-[48px] -bottom-1.5 w-px", isDone ? "bg-success/60" : "bg-border-control")} />
              )}
              <button
                type="button"
                disabled={disabled}
                aria-current={isCurrent ? "step" : undefined}
                aria-label={`Step ${index + 1} of ${STEPS.length}: ${step.short}, ${state}`}
                onClick={() => onSelect(index)}
                className={cn(
                  "group flex min-h-11 min-w-11 rounded-xl text-left transition-colors motion-reduce:transition-none",
                  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 disabled:cursor-not-allowed disabled:opacity-60",
                  rail ? "w-full items-start gap-3.5 px-2.5 py-2.5" : "flex-col items-center gap-1.5 px-1.5 py-1 sm:px-2",
                  rail && isCurrent && "bg-primary/10",
                  !isCurrent && "hover:bg-interactive/50",
                )}
              >
                <span
                  aria-hidden="true"
                  className={cn(
                    "relative flex h-8 w-8 shrink-0 items-center justify-center rounded-full border text-[14px] font-semibold tabular-nums transition-colors motion-reduce:transition-none",
                    isCurrent && "border-primary bg-primary text-primary-foreground ring-4 ring-primary/25",
                    isDone && "border-success/60 bg-success/15 text-success",
                    !isCurrent && !isDone && "border-border-control bg-transparent text-muted-foreground group-hover:text-foreground",
                  )}
                >
                  {index + 1}
                  {isDone && (
                    <IconCheckCircle aria-hidden="true" strokeWidth={2.5} className="absolute -bottom-1 -right-1 h-4 w-4 rounded-full bg-surface text-success" />
                  )}
                </span>
                <span aria-hidden="true" className={cn("flex min-w-0 flex-col", rail ? "gap-0.5 pt-0.5" : "hidden items-center sm:flex")}>
                  <span className={cn("truncate text-[15px] leading-snug", isCurrent ? "font-semibold text-foreground" : isDone ? "font-medium text-foreground" : "font-medium text-foreground-secondary")}>
                    {step.short}
                  </span>
                  <span className={cn("truncate text-[13px] leading-snug", isCurrent ? "text-primary" : isDone ? "text-success" : "text-muted-foreground")}>
                    {stepStatusText(index, state)}
                  </span>
                </span>
              </button>
              {!rail && !last && <span aria-hidden="true" data-connector className={cn("mx-1 mt-[22px] h-px min-w-3 flex-1", isDone ? "bg-success/60" : "bg-border-control")} />}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}
