import { useId, useRef, useState } from "react";
import { IconCheckCircle, IconChevronDown, IconChevronUp } from "@/components/icons";
import { cn } from "@/lib/utils";
import { STEPS } from "./intakeModel";
import type { IntakeStepperProps } from "./IntakeStepper";

/**
 * The Stepper for narrow screens (rendered INSTEAD of the desktop one, never beside it, so there is only one set of step
 * controls in the document). Collapsed it is one button - "Step 3 of 5", the step's name and a five-segment bar; opened
 * it lists all five steps as rows, each with its number in a circle.
 *
 * Nothing here decides what is complete or reachable: `completed` and `disabled` come from the wizard exactly as they do
 * for the desktop Stepper (a step is complete only if it was visited AND its answers are valid; the current step is never
 * shown as complete), and a row calls `onSelect` just like a desktop pill. A number is never replaced by a check - a
 * completed row keeps its number and gains a separate outlined check on the right.
 *
 * Colours are semantic tokens only: current `primary`/`selected`, completed `success` (a tint for the number, the solid token for the segment and the
 * check), neutral `interactive`. Both themes come from the token values; nothing here is a fixed hex colour.
 */
export function IntakeStepperMobile({ currentIndex, completed, disabled, onSelect }: IntakeStepperProps) {
  const [open, setOpen] = useState(false);
  const listId = useId();
  const toggleRef = useRef<HTMLButtonElement>(null);
  const current = STEPS[currentIndex]!;
  const isDoneAt = (index: number) => completed[index] === true && index !== currentIndex;
  const doneCount = STEPS.filter((_, index) => isDoneAt(index)).length;

  return (
    <nav
      aria-label="Intake progress"
      className="rounded-xl border border-border bg-surface"
      onKeyDown={(event) => {
        if (event.key !== "Escape" || !open) return;
        setOpen(false);
        toggleRef.current?.focus();
      }}
    >
      <button
        ref={toggleRef}
        type="button"
        aria-expanded={open}
        aria-controls={listId}
        aria-label={`Progress: step ${currentIndex + 1} of ${STEPS.length}, ${current.short}, ${doneCount} of ${STEPS.length} steps completed`}
        onClick={() => setOpen((value) => !value)}
        className="flex min-h-11 w-full items-center justify-between gap-3 rounded-xl px-4 py-3 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1"
      >
        <span className="flex min-w-0 flex-col">
          <span className="text-[14px] text-muted-foreground">
            Step {currentIndex + 1} of {STEPS.length}
          </span>
          <span className="break-words text-[18px] font-semibold leading-snug">{current.short}</span>
        </span>
        {open ? (
          <IconChevronUp aria-hidden="true" className="h-5 w-5 shrink-0 text-muted-foreground" />
        ) : (
          <IconChevronDown aria-hidden="true" className="h-5 w-5 shrink-0 text-muted-foreground" />
        )}
      </button>

      <div aria-hidden="true" className="flex gap-1.5 px-4 pb-3">
        {STEPS.map((step, index) => {
          const state = index === currentIndex ? "current" : isDoneAt(index) ? "completed" : "upcoming";
          return (
            <span
              key={step.key}
              data-segment={state}
              className={cn(
                "h-1.5 flex-1 rounded-full",
                state === "current" && "bg-primary",
                state === "completed" && "bg-success",
                state === "upcoming" && "bg-interactive",
              )}
            />
          );
        })}
      </div>

      <ol id={listId} hidden={!open} className="flex flex-col gap-1 border-t border-border p-2 [&[hidden]]:hidden">
        {STEPS.map((step, index) => {
          const isCurrent = index === currentIndex;
          const isDone = isDoneAt(index);
          const state = isCurrent ? "current" : isDone ? "completed" : "not completed";
          return (
            <li key={step.key}>
              <button
                type="button"
                disabled={disabled}
                aria-current={isCurrent ? "step" : undefined}
                aria-label={`Step ${index + 1} of ${STEPS.length}: ${step.short}, ${state}`}
                onClick={() => {
                  setOpen(false);
                  onSelect(index);
                }}
                className={cn(
                  "flex min-h-12 w-full items-center gap-3 rounded-lg px-3 py-2 text-left transition-colors motion-reduce:transition-none",
                  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 disabled:cursor-not-allowed disabled:opacity-60",
                  isCurrent ? "bg-selected text-selected-foreground" : "text-foreground hover:bg-muted",
                )}
              >
                <span
                  aria-hidden="true"
                  className={cn(
                    "flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[15px] font-semibold",
                    isCurrent && "bg-primary text-primary-foreground ring-2 ring-ring/60",
                    isDone && "bg-success/15 text-success",
                    !isCurrent && !isDone && "bg-interactive text-muted-foreground",
                  )}
                >
                  {index + 1}
                </span>
                <span aria-hidden="true" className="min-w-0 flex-1 break-words text-[16px] font-medium">
                  {step.short}
                </span>
                {isCurrent && (
                  <span aria-hidden="true" className="shrink-0 text-[13px] font-semibold">
                    Current
                  </span>
                )}
                {isDone && (
                  <IconCheckCircle
                    aria-hidden="true"
                    strokeWidth={2.5}
                    className="h-6 w-6 shrink-0 text-success"
                  />
                )}
              </button>
            </li>
          );
        })}
      </ol>
    </nav>
  );
}
