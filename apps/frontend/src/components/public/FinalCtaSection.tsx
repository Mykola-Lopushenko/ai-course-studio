import { Link } from "react-router-dom";
import { cn } from "@/lib/utils";
import { buttonVariants } from "@/components/ui/button";
import { HeroLightTrails } from "./HeroLightTrails";
import { FINAL_CTA_CONTENT } from "./landingContent";
import { usePublicCta } from "./usePublicCta";

/** The closing call to action: same auth-aware behaviour as the hero and header, no urgency or discounts. */
export function FinalCtaSection({ reduceMotion }: { reduceMotion: boolean }) {
  const cta = usePublicCta();
  return (
    <section aria-labelledby="final-cta-heading" className="relative isolate overflow-hidden border-t border-border-subtle px-gutter py-24 sm:py-32">
      <HeroLightTrails animated={!reduceMotion} />
      <div className="mx-auto flex w-full max-w-2xl flex-col items-center text-center">
        <h2 id="final-cta-heading" className="text-balance text-3xl font-semibold tracking-tight sm:text-5xl">
          {FINAL_CTA_CONTENT.heading}
        </h2>
        <p className="mt-5 text-base leading-relaxed text-foreground-secondary sm:text-lg">{FINAL_CTA_CONTENT.body}</p>
        <Link to={cta.to} className={cn(buttonVariants({ size: "lg" }), "mt-9 w-full sm:w-auto sm:min-w-44")}>
          {cta.label}
        </Link>
      </div>
    </section>
  );
}
