import { Link } from "react-router-dom";
import { motion } from "motion/react";
import { buttonVariants } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { PRICING_COPY, revealProps, SECTION_IDS } from "./landingContent";
import { PUBLIC_PRICING } from "./publicPricing";
import { usePublicCta } from "./usePublicCta";

/**
 * Public pricing, rendered entirely from the shared credit catalog
 * (`PUBLIC_PRICING`). It is informational: one call to action leads to the
 * normal sign-in/workspace route and there is no checkout, Stripe call or API
 * request of any kind here.
 */
export function PricingSection({ reduceMotion }: { reduceMotion: boolean }) {
  const cta = usePublicCta();
  const { packages, topups } = PUBLIC_PRICING;
  return (
    <section
      id={SECTION_IDS.pricing}
      aria-labelledby="pricing-heading"
      className="scroll-mt-24 border-t border-border-subtle bg-muted/20 px-gutter py-20 sm:py-28"
    >
      <div className="mx-auto w-full max-w-[1280px]">
        <div className="mx-auto max-w-2xl text-center">
          <h2 id="pricing-heading" className="text-balance text-3xl font-semibold tracking-tight sm:text-4xl">
            {PRICING_COPY.heading}
          </h2>
          <p className="mt-4 text-base leading-relaxed text-muted-foreground sm:text-lg">{PRICING_COPY.body}</p>
        </div>

        <ul className="mx-auto mt-12 grid max-w-5xl gap-4 md:grid-cols-3 md:gap-6">
          {packages.map((pkg, index) => (
            <motion.li
              key={pkg.id}
              {...revealProps(reduceMotion, index * 0.05)}
              data-package-id={pkg.id}
              className="flex flex-col rounded-2xl border border-border bg-surface p-6 sm:p-7"
            >
              <h3 className="text-lg font-semibold leading-snug">{pkg.name}</h3>
              <p className="mt-5 text-4xl font-semibold tracking-tight">{pkg.priceLabel}</p>
              <p className="mt-2 text-base text-foreground-secondary">{pkg.creditsLabel}</p>
              <p className="mt-5 border-t border-border-subtle pt-4 text-sm text-muted-foreground">{PRICING_COPY.oneTime}</p>
            </motion.li>
          ))}
        </ul>

        <div className="mx-auto mt-8 max-w-5xl rounded-2xl border border-border-subtle p-6 sm:p-7">
          <h3 className="text-base font-semibold">{PRICING_COPY.topupsHeading}</h3>
          <p className="mt-1 text-sm text-muted-foreground">{PRICING_COPY.topupsBody}</p>
          <ul className="mt-4 grid gap-2 sm:grid-cols-3 sm:gap-4">
            {topups.map((pkg) => (
              <li key={pkg.id} data-package-id={pkg.id} className="flex items-baseline justify-between gap-3 rounded-lg bg-surface px-4 py-3 text-sm">
                <span className="text-foreground-secondary">{pkg.credits.toLocaleString("en-US")} additional credits</span>
                <span className="font-semibold">{pkg.priceLabel}</span>
              </li>
            ))}
          </ul>
        </div>

        <div className="mt-10 flex flex-col items-center gap-4 text-center">
          <Link to={cta.to} className={cn(buttonVariants({ size: "lg" }), "w-full sm:w-auto sm:min-w-44")}>
            {cta.label}
          </Link>
          <p className="max-w-xl text-sm leading-relaxed text-muted-foreground">{PRICING_COPY.note}</p>
        </div>
      </div>
    </section>
  );
}
