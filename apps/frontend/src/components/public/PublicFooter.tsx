import { Link } from "react-router-dom";
import { cn } from "@/lib/utils";
import { FOOTER_CONTENT, PUBLIC_NAV_ITEMS } from "./landingContent";
import { usePublicCta } from "./usePublicCta";

const footerLinkClass =
  "inline-flex min-h-11 items-center rounded-md text-sm text-muted-foreground transition-colors hover:text-foreground " +
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2";

/**
 * Public footer: brand, the same section links as the header, and one quiet
 * account link that follows the resolved session. Deliberately no legal,
 * social or contact links - those pages do not exist.
 */
export function PublicFooter() {
  const cta = usePublicCta();
  // A confirmed signed-out visitor sees "Sign in"; anyone else sees the neutral/primary action label.
  const account = cta.secondary ?? { label: cta.label, to: cta.to };

  return (
    <footer className="border-t border-border bg-muted/20">
      <div className="mx-auto flex w-full max-w-[1280px] flex-col gap-8 px-gutter py-10 md:flex-row md:items-start md:justify-between">
        <div className="max-w-sm">
          <p className="text-base font-semibold tracking-tight">AI Course Builder</p>
          <p className="mt-2 text-sm leading-relaxed text-muted-foreground">{FOOTER_CONTENT.tagline}</p>
        </div>
        <nav aria-label="Footer" className="flex flex-wrap gap-x-5 md:justify-end">
          {PUBLIC_NAV_ITEMS.filter((item) => item.to !== "/").map((item) => (
            <Link key={item.label} to={item.to} className={footerLinkClass}>
              {item.label}
            </Link>
          ))}
          <Link to={account.to} className={cn(footerLinkClass, "font-medium text-foreground-secondary")}>
            {account.label}
          </Link>
        </nav>
      </div>
      <div className="border-t border-border-subtle">
        <p className="mx-auto w-full max-w-[1280px] px-gutter py-4 text-xs text-muted-foreground">
          &copy; {new Date().getFullYear()} AI Course Builder. All rights reserved.
        </p>
      </div>
    </footer>
  );
}
