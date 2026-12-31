import { Link } from "react-router-dom";
import { motion, useReducedMotion } from "motion/react";
import { buttonVariants } from "@/components/ui/button";
import { IconPlus } from "@/components/icons";
import { cn } from "@/lib/utils";
import { firstNameOf } from "./dashboardData";

const EASE_ENTER: [number, number, number, number] = [0, 0, 0.2, 1];

/**
 * Decorative light lines. Original inline SVG: no image request, no canvas.
 * Hidden from assistive technology and from pointer/keyboard interaction.
 * The lines draw in once (finite, ~1.4 s) and then stay still; with reduced
 * motion the finished composition is rendered immediately. Shown from `lg`
 * only: below that the gradients alone carry the hero.
 *
 * It lives in its OWN grid column (see DashboardHero), so it can never sit under
 * the text whatever the available width is; its left edge fades out so the
 * lines do not end abruptly at the column boundary.
 */
function HeroArtwork({ reduceMotion }: { reduceMotion: boolean | null }) {
  const lines = [
    { d: "M-20 200 C 90 190, 150 110, 260 120 S 400 60, 520 20", className: "stroke-accent", opacity: 0.55, delay: 0 },
    { d: "M-20 230 C 110 215, 170 150, 280 156 S 410 110, 520 70", className: "stroke-glow", opacity: 0.6, delay: 0.12 },
    { d: "M-20 170 C 80 170, 140 80, 250 86 S 390 20, 520 -10", className: "stroke-primary", opacity: 0.4, delay: 0.24 },
  ] as const;
  return (
    <div
      aria-hidden="true"
      data-testid="dashboard-hero-art"
      className="pointer-events-none relative hidden min-h-[11rem] self-stretch [mask-image:linear-gradient(to_right,transparent,black_30%)] lg:block"
    >
      <svg
        viewBox="0 0 500 240"
        preserveAspectRatio="xMaxYMid slice"
        className="absolute inset-0 h-full w-full"
        focusable="false"
      >
        {lines.map((line) => (
          <motion.path
            key={line.d}
            d={line.d}
            fill="none"
            strokeWidth={1.5}
            strokeLinecap="round"
            className={line.className}
            initial={reduceMotion ? false : { pathLength: 0, opacity: 0 }}
            animate={{ pathLength: 1, opacity: line.opacity }}
            transition={{ duration: reduceMotion ? 0 : 1.4, delay: reduceMotion ? 0 : line.delay, ease: EASE_ENTER }}
          />
        ))}
        <circle cx="400" cy="70" r="3" className="fill-accent" opacity="0.7" />
        <circle cx="300" cy="118" r="2" className="fill-glow" opacity="0.8" />
      </svg>
    </div>
  );
}

/** Welcome hero: eyebrow, personalised h1, supporting copy and the single create action. */
export function DashboardHero({ name }: { name: string | null | undefined }) {
  const reduceMotion = useReducedMotion();
  const firstName = firstNameOf(name);
  return (
    <section
      aria-labelledby="dashboard-heading"
      className="relative isolate overflow-hidden rounded-2xl border border-border bg-surface-raised px-5 py-8 shadow-raised sm:px-8 sm:py-10 lg:grid lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)] lg:items-center lg:gap-8 lg:px-10 lg:py-12"
    >
      <div aria-hidden="true" className="pointer-events-none absolute inset-0 -z-10 bg-hero-gradient" />
      <div
        aria-hidden="true"
        className="pointer-events-none absolute -bottom-24 -left-16 -z-10 h-56 w-72 rounded-full bg-glow/10 blur-3xl"
      />
      <div className="relative min-w-0 max-w-xl">
        <p className="text-[13px] font-semibold uppercase tracking-[0.14em] text-muted-foreground">
          Your AI creative studio
        </p>
        <h1
          id="dashboard-heading"
          className="mt-3 text-[28px] font-semibold leading-tight tracking-tight [overflow-wrap:anywhere] sm:text-[32px] lg:text-4xl"
        >
          {firstName ? `Welcome back, ${firstName}` : "Welcome back"}
        </h1>
        <p className="mt-3 max-w-prose text-[15px] leading-relaxed text-foreground-secondary sm:text-base">
          Shape a new course idea into a finished production, or pick up the one you were working on.
        </p>
        <Link
          to="/app/courses/new"
          className={cn(buttonVariants({ size: "lg" }), "mt-6 w-full gap-2 sm:w-auto")}
        >
          <IconPlus className="h-5 w-5" aria-hidden="true" />
          Create new course
        </Link>
      </div>
      <HeroArtwork reduceMotion={reduceMotion} />
    </section>
  );
}
