import { useId } from "react";
import { cn } from "@/lib/utils";
import "./heroTrails.css";

/**
 * Decorative light trails and a soft glow. Pure presentation: hidden from
 * assistive technology, never intercepts the pointer, and sits behind content.
 * `animated` adds the one-shot settle animation (see heroTrails.css); callers
 * pass `false` under reduced motion, in which case the trails are simply static.
 */
export function HeroLightTrails({ animated = true, className }: { animated?: boolean; className?: string }) {
  const id = useId().replace(/:/g, "");
  const gradientA = `pt-a-${id}`;
  const gradientB = `pt-b-${id}`;

  return (
    <div
      aria-hidden="true"
      data-decorative="hero-trails"
      className={cn("pt-trails pointer-events-none absolute inset-0 -z-10 overflow-hidden", animated && "pt-animate", className)}
    >
      <div className="pt-glow" />
      <svg className="pt-trail-layer" viewBox="0 0 1440 640" preserveAspectRatio="xMidYMid slice" fill="none" focusable="false">
        <defs>
          <linearGradient id={gradientA} x1="0" y1="0" x2="1" y2="0">
            <stop offset="0" style={{ stopColor: "hsl(var(--accent) / 0)" }} />
            <stop offset="0.5" style={{ stopColor: "hsl(var(--accent) / 0.55)" }} />
            <stop offset="1" style={{ stopColor: "hsl(var(--glow) / 0)" }} />
          </linearGradient>
          <linearGradient id={gradientB} x1="1" y1="0" x2="0" y2="0">
            <stop offset="0" style={{ stopColor: "hsl(var(--glow) / 0)" }} />
            <stop offset="0.5" style={{ stopColor: "hsl(var(--glow) / 0.5)" }} />
            <stop offset="1" style={{ stopColor: "hsl(var(--accent) / 0)" }} />
          </linearGradient>
        </defs>
        <path d="M-40 520C260 430 420 150 720 170S1180 420 1480 300" stroke={`url(#${gradientA})`} strokeWidth="1.5" vectorEffect="non-scaling-stroke" />
        <path d="M-40 580C300 520 520 250 820 260S1220 470 1480 380" stroke={`url(#${gradientB})`} strokeWidth="1.25" vectorEffect="non-scaling-stroke" />
        <path d="M-40 440C220 330 460 80 760 90S1160 330 1480 200" stroke={`url(#${gradientA})`} strokeWidth="1" opacity="0.7" vectorEffect="non-scaling-stroke" />
      </svg>
    </div>
  );
}
