import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/utils";
import { IconLoader } from "@/components/icons";

/**
 * Hand-authored in shadcn/ui's own convention (cva variants, forwardRef,
 * no runtime dependency beyond cva/clsx/tailwind-merge - same as what the
 * shadcn CLI would generate). The shadcn CLI itself needs network access
 * this environment doesn't have; run `npx shadcn@latest add button` later
 * to pull the upstream version if you want it instead, or keep this one -
 * it follows the same API (variant/size props, asChild-free forwardRef).
 *
 * UX-1C.2: Deep Ocean semantic states. Hover/active use explicit tokens
 * (`primary-hover`, `interactive`, `danger-hover`, ...) rather than opacity,
 * and disabled controls use a readable muted foreground on a distinct muted
 * surface instead of a blanket `opacity-50`. All pre-existing variant and
 * size names (`default | outline | ghost | destructive`, `default | sm | lg`)
 * keep working; `secondary` and the `xs` / `icon*` sizes are additive.
 */
export const buttonVariants = cva(
  "inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-md font-medium " +
    "transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring " +
    "focus-visible:ring-offset-2 disabled:pointer-events-none [&_svg]:shrink-0",
  {
    variants: {
      variant: {
        default: "bg-primary text-primary-foreground hover:bg-primary-hover active:bg-primary-active",
        secondary:
          "border border-border bg-interactive text-foreground hover:bg-interactive-hover active:bg-selected",
        outline:
          "border border-border-control bg-transparent hover:bg-interactive active:bg-interactive-hover",
        ghost: "hover:bg-interactive active:bg-interactive-hover",
        destructive: "bg-danger text-danger-foreground hover:bg-danger-hover",
      },
      size: {
        xs: "h-8 rounded-md px-3 text-[13px]",
        sm: "h-9 rounded-md px-3 text-sm",
        default: "h-11 px-5 text-sm",
        lg: "h-12 rounded-md px-8 text-base",
        "icon-xs": "h-8 w-8 p-0 text-sm",
        "icon-sm": "h-9 w-9 p-0 text-sm",
        icon: "h-11 w-11 p-0 text-sm",
      },
      /**
       * Internal: `semantic` = token-based disabled look; `legacy` keeps the
       * previous `opacity-50` for buttons whose consumer supplies its own
       * background/text colour (e.g. the AI-panel buttons), so the semantic
       * disabled colours never fight a consumer colour override.
       */
      disabledStyle: {
        semantic: "",
        legacy: "disabled:opacity-50",
      },
    },
    compoundVariants: [
      {
        variant: "default",
        disabledStyle: "semantic",
        class: "disabled:bg-muted disabled:text-muted-foreground",
      },
      {
        // Stays recognisably destructive (e.g. a Cancel that is mid-cancellation):
        // the danger hue at 60% with white text, instead of turning neutral grey.
        variant: "destructive",
        disabledStyle: "semantic",
        class: "disabled:bg-danger/60 disabled:text-danger-foreground",
      },
      {
        variant: "secondary",
        disabledStyle: "semantic",
        class: "disabled:border-border-subtle disabled:bg-muted disabled:text-muted-foreground",
      },
      {
        variant: "outline",
        disabledStyle: "semantic",
        class: "disabled:border-border disabled:text-muted-foreground",
      },
      {
        variant: "ghost",
        disabledStyle: "semantic",
        class: "disabled:text-muted-foreground",
      },
    ],
    defaultVariants: {
      variant: "default",
      size: "default",
      disabledStyle: "semantic",
    },
  },
);

/** Unmodified `text-*` utilities that set size/alignment rather than colour. */
const TEXT_NON_COLOR = /^text-(?:xs|sm|base|lg|xl|[2-9]xl|left|center|right|justify|start|end|wrap|nowrap|balance|pretty|ellipsis|clip|\[[\d.]+(?:px|rem|em)\])$/;

/**
 * True when the consumer's `className` sets its own (unmodified) background or
 * text colour. Such buttons keep the previous `opacity-50` disabled look.
 */
export function hasColorOverride(className?: string): boolean {
  if (!className) return false;
  return className
    .split(/\s+/)
    .map(stripImportant)
    .some((token) => token.startsWith("bg-") || (token.startsWith("text-") && !TEXT_NON_COLOR.test(token)));
}

/**
 * Tailwind's important modifier is a leading `!` (`!bg-ai`). It wins over the
 * `disabled:` colour utilities, so it must be classified like the plain
 * utility. Variant-prefixed tokens (`hover:bg-x`, `md:text-y`) are still not
 * counted: they do not set the resting colour. Non-colour `bg-*` utilities
 * (`bg-cover`, `bg-gradient-*`) are conservatively treated as overrides; that
 * only selects the previous `opacity-50` disabled look, so it fails safe.
 */
function stripImportant(token: string): string {
  return token.startsWith("!") ? token.slice(1) : token;
}

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    Omit<VariantProps<typeof buttonVariants>, "disabledStyle"> {
  /**
   * Additive. While true the button shows a spinner, sets `aria-busy` and
   * `aria-disabled`, and ignores clicks (it is NOT given the native `disabled`
   * attribute, so keyboard focus and its accessible name are preserved).
   * Existing asynchronous consumers are not migrated to it.
   *
   * Guarantee: a click (pointer, or Enter / Space on the focused button) does
   * not call the consumer `onClick`, does not bubble to ancestors and does not
   * trigger the button's own default action (so it does not submit its form).
   * It is NOT a general submission lock: `form.requestSubmit()`, `form.submit()`
   * and Enter in a field when another control is the form's default button are
   * not affected. Consumers keep their own in-flight guards. The button does
   * not receive `pointer-events-none`, so a click is never delivered to
   * whatever is underneath it and the `cursor-progress` cursor is effective.
   * `aria-busy` is not announced by most screen readers; consumers expose
   * progress through their own status region.
   */
  loading?: boolean;
}

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, loading = false, onClick, children, ...props }, ref) => {
    const handleClick: React.MouseEventHandler<HTMLButtonElement> | undefined = loading
      ? (event) => {
          event.preventDefault();
          event.stopPropagation();
        }
      : onClick;

    return (
      <button
        ref={ref}
        className={cn(
          buttonVariants({
            variant,
            size,
            disabledStyle: hasColorOverride(className) ? "legacy" : "semantic",
          }),
          loading && "cursor-progress",
          className,
        )}
        {...props}
        {...(loading ? { "aria-busy": true, "aria-disabled": true } : null)}
        onClick={handleClick}
      >
        {loading && <IconLoader aria-hidden="true" className="h-4 w-4 animate-spin" />}
        {children}
      </button>
    );
  },
);
Button.displayName = "Button";
