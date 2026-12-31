import { cloneElement, isValidElement, useEffect, useId, useState } from "react";
import type { ReactElement, ReactNode } from "react";
import { Label } from "@/components/ui/label";
import { IconChevronDown, IconChevronUp, IconPlus } from "@/components/icons";

/**
 * A labelled form control. The label is tied to the control with `htmlFor`; a required control also gets `aria-required`,
 * and its error / helper text is tied to it with `aria-describedby` (the control is cloned with those attributes, so
 * callers pass the bare Input / Select / Textarea). A visible `*` marks required fields; the `*` is hidden from
 * assistive technology because `aria-required` already says it.
 */
export function Field({
  id,
  label,
  children,
  required,
  helper,
  error,
}: {
  id: string;
  label: string;
  children: ReactElement<Record<string, unknown>>;
  required?: boolean;
  helper?: string;
  error?: string;
}) {
  const noteId = error ? `${id}-error` : helper ? `${id}-helper` : undefined;
  const control = isValidElement(children)
    ? cloneElement(children, {
        id,
        "aria-required": required ? true : undefined,
        "aria-invalid": error ? true : undefined,
        "aria-describedby": noteId,
      })
    : children;
  return (
    <div className="flex flex-col gap-2">
      <Label htmlFor={id} className="flex items-center gap-1 text-[15px] font-semibold leading-snug tracking-[0.005em]">
        {label}
        {required && (
          <span className="text-danger" aria-hidden="true">
            *
          </span>
        )}
      </Label>
      {control}
      {error ? (
        <p id={`${id}-error`} className="text-[14px] font-medium text-danger">
          {error}
        </p>
      ) : helper ? (
        <p id={`${id}-helper`} className="text-[14px] leading-relaxed text-muted-foreground">
          {helper}
        </p>
      ) : null}
    </div>
  );
}

/**
 * Progressive disclosure for optional fields. The content stays MOUNTED while collapsed (`hidden`), so typed values are
 * never lost by closing it, and it opens by itself when it already holds a value (`defaultOpen`) or when one of its
 * fields has an error (`forceOpen`) - an error is never left inside a closed section.
 */
export function Disclosure({
  title,
  defaultOpen,
  forceOpen,
  children,
}: {
  title: string;
  defaultOpen?: boolean;
  forceOpen?: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(Boolean(defaultOpen));
  const panelId = useId();
  useEffect(() => {
    if (forceOpen) setOpen(true);
  }, [forceOpen]);
  return (
    <div className="flex flex-col gap-5">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((value) => !value)}
        className="group flex min-h-12 w-full items-center gap-3 rounded-xl border border-dashed border-border-control px-4 text-left text-[15px] font-medium text-foreground-secondary transition-colors hover:border-primary/60 hover:bg-interactive/50 hover:text-foreground motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
      >
        <IconPlus aria-hidden="true" className={`h-4 w-4 shrink-0 text-primary transition-transform motion-reduce:transition-none ${open ? "rotate-45" : ""}`} />
        <span className="flex-1">{title}</span>
        {open ? <IconChevronUp aria-hidden="true" className="h-5 w-5 shrink-0" /> : <IconChevronDown aria-hidden="true" className="h-5 w-5 shrink-0" />}
      </button>
      <div id={panelId} hidden={!open} className="flex flex-col gap-7 [&[hidden]]:hidden">
        {children}
      </div>
    </div>
  );
}

/**
 * A titled band of related fields: a quiet icon tile, a title and one line of guidance. It is NOT a heading (the step's own h2 stays the only one) and
 * it is not a landmark; it only groups what follows visually. Bands after the first are separated by a hairline.
 */
export function GroupHeader({ icon, title, description, first = false }: { icon: ReactNode; title: string; description?: string; first?: boolean }) {
  return (
    <div className={`flex items-start gap-3.5 ${first ? "" : "border-t border-border-subtle pt-8"}`}>
      <span aria-hidden="true" className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-primary/15 text-primary [&>svg]:h-[18px] [&>svg]:w-[18px]">
        {icon}
      </span>
      <div className="flex min-w-0 flex-col gap-0.5">
        <p className="text-[17px] font-semibold leading-snug tracking-tight">{title}</p>
        {description && <p className="text-[14px] leading-relaxed text-muted-foreground">{description}</p>}
      </div>
    </div>
  );
}
