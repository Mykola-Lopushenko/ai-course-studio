import { useEffect } from "react";
import { useLocation } from "react-router-dom";
import { useReducedMotion } from "motion/react";
import { FaqSection } from "@/components/public/FaqSection";
import { FeaturesSection } from "@/components/public/FeaturesSection";
import { FinalCtaSection } from "@/components/public/FinalCtaSection";
import { HeroSection } from "@/components/public/HeroSection";
import { HowItWorksSection } from "@/components/public/HowItWorksSection";
import { PricingSection } from "@/components/public/PricingSection";
import { WorkspaceShowcase } from "@/components/public/WorkspaceShowcase";

/**
 * The public landing page (UX-2G): a short product story composed of focused
 * sections. All copy lives in `components/public/landingContent.ts` and all
 * pricing comes from the shared credit catalog (`publicPricing.ts`).
 *
 * Section navigation: links such as `/#pricing` change the router location but
 * a hash change alone does not scroll, so this page scrolls the target section
 * into view whenever the location (hash or key) changes - including the first
 * render for a direct `/#pricing` URL and a navigation arriving from another
 * route. The sticky header offset comes from `scroll-mt-*` on each section, no
 * timers are involved, focus is never moved, and the global scroll behaviour
 * is left alone.
 */
export function LandingPage() {
  const reduceMotion = useReducedMotion() ?? false;
  const { hash, key } = useLocation();

  useEffect(() => {
    if (!hash) return;
    let id = hash.slice(1);
    try {
      id = decodeURIComponent(id);
    } catch {
      // A malformed escape: fall back to the raw fragment.
    }
    document.getElementById(id)?.scrollIntoView?.({ block: "start" });
  }, [hash, key]);

  return (
    <div className="flex flex-col">
      <HeroSection reduceMotion={reduceMotion} />
      <WorkspaceShowcase reduceMotion={reduceMotion} />
      <HowItWorksSection reduceMotion={reduceMotion} />
      <FeaturesSection reduceMotion={reduceMotion} />
      <PricingSection reduceMotion={reduceMotion} />
      <FaqSection />
      <FinalCtaSection reduceMotion={reduceMotion} />
    </div>
  );
}
