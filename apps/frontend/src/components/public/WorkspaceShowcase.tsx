import { motion } from "motion/react";
import { IconCheckCircle } from "@/components/icons";
import { cn } from "@/lib/utils";
import { revealProps, SHOWCASE_CONTENT } from "./landingContent";

type RailStatus = (typeof SHOWCASE_CONTENT.rail)[number]["status"];

function RailItem({ label, status }: { label: string; status: RailStatus }) {
  return (
    <li
      className={cn(
        "flex items-center gap-2.5 rounded-md px-2.5 py-2 text-sm",
        status === "current" ? "bg-selected text-selected-foreground" : "text-muted-foreground",
      )}
    >
      {status === "done" ? (
        <IconCheckCircle className="h-4 w-4 shrink-0 text-success" />
      ) : (
        <span className={cn("h-2.5 w-2.5 shrink-0 rounded-full border", status === "current" ? "border-primary bg-primary" : "border-border-control")} />
      )}
      <span>{label}</span>
    </li>
  );
}

/**
 * A clearly labelled ILLUSTRATION of the workflow's shape, drawn with CSS and
 * theme tokens. It is not a screenshot, contains no controls and shows only
 * supported stages (no video, no course export, no Slides V2). Its internals
 * are hidden from assistive technology; the caption carries the label.
 */
export function WorkspaceShowcase({ reduceMotion }: { reduceMotion: boolean }) {
  return (
    <section aria-labelledby="showcase-heading" className="px-gutter pb-20 sm:pb-28">
      <div className="mx-auto w-full max-w-[1280px]">
        <div className="mx-auto max-w-2xl text-center">
          <h2 id="showcase-heading" className="text-balance text-3xl font-semibold tracking-tight sm:text-4xl">
            {SHOWCASE_CONTENT.heading}
          </h2>
          <p className="mt-4 text-base leading-relaxed text-muted-foreground sm:text-lg">{SHOWCASE_CONTENT.body}</p>
        </div>

        <motion.figure {...revealProps(reduceMotion)} className="mx-auto mt-10 max-w-5xl">
          <div
            aria-hidden="true"
            data-decorative="workspace-illustration"
            className="overflow-hidden rounded-2xl border border-border bg-surface shadow-overlay"
          >
            <div className="flex items-center gap-2 border-b border-border-subtle bg-sidebar px-4 py-3">
              <span className="h-2.5 w-2.5 rounded-full bg-border-control" />
              <span className="h-2.5 w-2.5 rounded-full bg-border-control" />
              <span className="h-2.5 w-2.5 rounded-full bg-border-control" />
            </div>
            <div className="grid gap-4 p-4 sm:p-6 md:grid-cols-[13rem_minmax(0,1fr)] lg:grid-cols-[13rem_minmax(0,1.3fr)_minmax(0,1fr)]">
              <ul className="hidden flex-col gap-1 md:flex">
                {SHOWCASE_CONTENT.rail.map((item) => (
                  <RailItem key={item.label} label={item.label} status={item.status} />
                ))}
              </ul>

              <div className="min-w-0 rounded-xl border border-border bg-background p-4 sm:p-5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-sm font-medium">{SHOWCASE_CONTENT.scriptTitle}</span>
                  <span className="rounded-full bg-muted px-2.5 py-0.5 text-xs text-muted-foreground">{SHOWCASE_CONTENT.scriptState}</span>
                </div>
                <div className="mt-4 flex flex-col gap-2.5">
                  <span className="h-2.5 w-2/5 rounded-full bg-foreground/70" />
                  <span className="h-2 w-full rounded-full bg-border" />
                  <span className="h-2 w-11/12 rounded-full bg-border" />
                  <span className="h-2 w-4/5 rounded-full bg-border" />
                  <span className="h-2 w-full rounded-full bg-border" />
                  <span className="h-2 w-2/3 rounded-full bg-border" />
                </div>
              </div>

              <div className="min-w-0 rounded-xl border border-border bg-background p-4 sm:p-5 md:col-start-2 lg:col-start-auto">
                <span className="text-sm font-medium">{SHOWCASE_CONTENT.slideTitle}</span>
                <div className="mt-4 flex aspect-video flex-col justify-center gap-2.5 rounded-lg border border-border bg-surface p-4">
                  <span className="h-3 w-3/5 rounded-full bg-primary/50" />
                  <span className="h-2 w-full rounded-full bg-border" />
                  <span className="h-2 w-5/6 rounded-full bg-border" />
                  <span className="h-2 w-2/3 rounded-full bg-border" />
                </div>
              </div>
            </div>
          </div>
          <figcaption className="mt-4 text-center text-sm text-muted-foreground">{SHOWCASE_CONTENT.caption}</figcaption>
        </motion.figure>
      </div>
    </section>
  );
}
