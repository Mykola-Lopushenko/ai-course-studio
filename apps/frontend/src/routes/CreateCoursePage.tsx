import { useRef, useState } from "react";
import type { FormEvent } from "react";
import { useNavigate } from "react-router-dom";
import { motion, useReducedMotion } from "motion/react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { IconArrowRight, IconLayers } from "@/components/icons";
import { Label } from "@/components/ui/label";
import { useCreateQuickCourse } from "@/hooks/useCourses";

/**
 * Quick-create: only a title is required up front (per the approved plan's
 * distinction between quickly starting a course and completing the full
 * intake). Immediately after creation we route into the intake wizard so
 * the user can keep going, or leave and resume later from the course's
 * detail page.
 *
 * The course is created once per submit (a synchronous guard covers a double
 * submit), the typed title stays when creation fails, and navigation happens
 * only after the course exists.
 */
export function CreateCoursePage() {
  const navigate = useNavigate();
  const reduceMotion = useReducedMotion();
  const [title, setTitle] = useState("");
  const [failed, setFailed] = useState(false);
  const submitting = useRef(false);
  const createCourse = useCreateQuickCourse();

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (!title.trim() || submitting.current) return;
    submitting.current = true;
    setFailed(false);
    try {
      const { course } = await createCourse.mutateAsync({ title: title.trim() });
      navigate(`/app/courses/${course.id}/intake`);
    } catch {
      setFailed(true);
    } finally {
      submitting.current = false;
    }
  }

  return (
    <div className="relative isolate mx-auto w-full max-w-[1040px] overflow-hidden rounded-[28px] border border-border bg-surface px-5 py-12 shadow-raised sm:px-12 sm:py-20">
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 -z-10 bg-[radial-gradient(55%_60%_at_50%_0%,hsl(var(--primary)/0.22),transparent),radial-gradient(40%_50%_at_92%_100%,hsl(var(--accent)/0.12),transparent)]"
      />
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 -z-10 opacity-50 [background-image:radial-gradient(hsl(var(--foreground)/0.16)_1px,transparent_1px)] [background-size:22px_22px] [mask-image:radial-gradient(75%_70%_at_50%_25%,black,transparent)]"
      />
      <motion.div
        initial={reduceMotion ? false : { opacity: 0, y: 8 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: reduceMotion ? 0 : 0.15 }}
        className="mx-auto flex w-full max-w-[600px] flex-col items-center gap-10 text-center"
      >
        <div className="flex flex-col items-center gap-6">
          <span aria-hidden="true" className="flex h-14 w-14 items-center justify-center rounded-2xl border border-border-control bg-muted/60 text-primary shadow-raised">
            <IconLayers className="h-7 w-7" />
          </span>
          <div className="flex flex-col items-center gap-4">
            <h1 className="text-[38px] font-semibold leading-[1.05] tracking-[-0.025em] sm:text-[56px]">
              Start a new <span className="text-primary">course</span>
            </h1>
            <p className="max-w-[44ch] text-[17px] leading-[1.65] text-foreground-secondary">Give it a working title. You can fill in the rest next, or later.</p>
          </div>
        </div>

        <form onSubmit={handleSubmit} className="flex w-full flex-col gap-5 rounded-2xl border border-border bg-background/60 p-5 text-left backdrop-blur sm:p-6">
          <div className="flex flex-col gap-2.5">
            <Label htmlFor="title" className="text-[15px] font-semibold leading-snug">
              Course title
            </Label>
            <Input
              id="title"
              autoFocus
              className="h-14 rounded-xl px-4 text-[18px]"
              value={title}
              maxLength={200}
              onChange={(event) => setTitle(event.target.value)}
              placeholder="e.g. Practical Contract Law for Freelancers"
              aria-describedby={failed ? "create-course-error" : "create-course-hint"}
              aria-invalid={failed ? true : undefined}
            />
            <p id="create-course-hint" className="text-[14px] leading-relaxed text-muted-foreground">
              A short working title is enough. You can change it any time.
            </p>
          </div>
          {failed && (
            <p id="create-course-error" role="alert" className="rounded-lg border border-danger/40 bg-danger/10 px-4 py-3 text-[15px] leading-relaxed text-danger">
              Could not create the course. Please try again.
            </p>
          )}
          <Button type="submit" size="lg" loading={createCourse.isPending} disabled={!title.trim()} className="h-12 w-full text-[16px]">
            {createCourse.isPending ? "Creating..." : "Create and continue"}
            {!createCourse.isPending && <IconArrowRight aria-hidden="true" className="h-4 w-4" />}
          </Button>
        </form>

        <ol aria-label="What happens next" className="grid w-full grid-cols-1 gap-5 text-left sm:grid-cols-3 sm:gap-6">
          {JOURNEY.map((item, index) => (
            <li key={item.title} className="flex items-start gap-3 sm:flex-col sm:gap-3">
              <span
                aria-hidden="true"
                className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-full border text-[14px] font-semibold tabular-nums ${
                  index === 0 ? "border-primary bg-primary text-primary-foreground ring-4 ring-primary/25" : "border-border-control text-muted-foreground"
                }`}
              >
                {index + 1}
              </span>
              <span className="flex flex-col gap-0.5">
                <span className="text-[15px] font-semibold leading-snug">{item.title}</span>
                <span className="text-[14px] leading-relaxed text-muted-foreground">{item.text}</span>
              </span>
            </li>
          ))}
        </ol>
      </motion.div>
    </div>
  );
}

/** What follows the title, in the order the product really does it (display only; nothing here starts automatically). */
const JOURNEY = [
  { title: "Name it", text: "A working title is all it takes to begin." },
  { title: "Add the details", text: "Audience, goals, style and research preferences, step by step." },
  { title: "Review and finish", text: "Check your answers before you save them." },
] as const;
