import { useId, useState, type ReactNode } from "react";
import { IconChevronDown, IconChevronUp } from "@/components/icons";
import { cn } from "@/lib/utils";

export interface BriefDisclosureProps {
  title: ReactNode;
  /** Decorative leading icon (hidden from assistive technology). */
  icon?: ReactNode;
  /** Short, truthful summary; shown only while collapsed so it never duplicates the full content. */
  summary?: ReactNode;
  /** Extra header content (e.g. a status badge). Rendered inside the heading but outside the button. */
  meta?: ReactNode;
  defaultOpen?: boolean;
  headingLevel?: 2 | 3;
  className?: string;
  children: ReactNode;
}

/**
 * Native-button disclosure. The panel stays mounted (hidden attribute) when
 * collapsed so unsaved drafts inside it survive; several disclosures can be
 * open at once because each owns its own state.
 */
export function BriefDisclosure({ title, icon, summary, meta, defaultOpen = false, headingLevel = 3, className, children }: BriefDisclosureProps) {
  const [open, setOpen] = useState(defaultOpen);
  const uid = useId();
  const panelId = `${uid}-panel`;
  const buttonId = `${uid}-button`;
  const Heading = headingLevel === 2 ? "h2" : "h3";
  return (
    <section className={cn("min-w-0 rounded-xl border border-border bg-surface", className)}>
      <div className="flex items-start gap-2">
        <Heading className="min-w-0 flex-1 text-lg font-semibold leading-snug">
          <button
            type="button"
            id={buttonId}
            aria-expanded={open}
            aria-controls={panelId}
            onClick={() => setOpen((v) => !v)}
            className="flex min-h-[44px] w-full items-start justify-between gap-3 rounded-xl px-4 py-3 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:px-5"
          >
            {icon ? (
              <span aria-hidden="true" className="mt-0.5 shrink-0 text-muted-foreground">
                {icon}
              </span>
            ) : null}
            <span className="flex min-w-0 flex-1 flex-col gap-1">
              <span className="break-words [overflow-wrap:anywhere]">{title}</span>
              {!open && summary ? (
                <span className="break-words text-sm font-normal text-muted-foreground [overflow-wrap:anywhere]">{summary}</span>
              ) : null}
            </span>
            {open ? <IconChevronUp className="mt-1 h-5 w-5 shrink-0" aria-hidden="true" /> : <IconChevronDown className="mt-1 h-5 w-5 shrink-0" aria-hidden="true" />}
          </button>
        </Heading>
        {meta ? <div className="shrink-0 px-4 py-3 sm:px-5">{meta}</div> : null}
      </div>
      <div
        id={panelId}
        role="region"
        aria-labelledby={buttonId}
        hidden={!open}
        className="border-t border-border px-4 py-4 sm:px-5 [&[hidden]]:hidden"
      >
        {children}
      </div>
    </section>
  );
}
