import { Link } from "react-router-dom";
import { IconArrowRight } from "@/components/icons";
import { buttonVariants } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { HeroLightTrails } from "./HeroLightTrails";
import { HERO_CONTENT } from "./landingContent";
import { usePublicCta } from "./usePublicCta";

/**
 * The hero. Its text and calls to action are plain, immediately visible
 * content - nothing here is animated from an invisible state. Only the
 * decorative trails animate (finitely) and only when motion is allowed.
 */
export function HeroSection({ reduceMotion }: { reduceMotion: boolean }) {
  const cta = usePublicCta();
  return (
    <section aria-labelledby="hero-heading" className="relative isolate overflow-hidden">
      <HeroLightTrails animated={!reduceMotion} />
      <div className="mx-auto flex w-full max-w-[1280px] flex-col items-center px-gutter pb-16 pt-14 text-center sm:pb-24 sm:pt-20 lg:pb-28 lg:pt-28">
        <p className="text-sm font-medium tracking-wide text-primary">{HERO_CONTENT.eyebrow}</p>
        <h1
          id="hero-heading"
          className="mt-5 max-w-4xl text-balance text-[2rem] font-semibold leading-[1.12] tracking-tight min-[400px]:text-4xl sm:text-5xl lg:text-6xl xl:text-7xl"
        >
          {HERO_CONTENT.headline}
        </h1>
        <p className="mt-6 max-w-2xl text-pretty text-base leading-relaxed text-foreground-secondary sm:text-lg">
          {HERO_CONTENT.body}
        </p>
        <div className="mt-9 flex w-full flex-col items-stretch gap-3 sm:w-auto sm:flex-row sm:items-center">
          <Link to={cta.to} className={cn(buttonVariants({ size: "lg" }), "sm:min-w-44")}>
            {cta.label}
            <IconArrowRight aria-hidden="true" className="h-4 w-4" />
          </Link>
          <Link to={HERO_CONTENT.secondaryCta.to} className={buttonVariants({ variant: "outline", size: "lg" })}>
            {HERO_CONTENT.secondaryCta.label}
          </Link>
        </div>
        <p className="mt-6 max-w-md text-sm text-muted-foreground">{HERO_CONTENT.note}</p>
      </div>
    </section>
  );
}
