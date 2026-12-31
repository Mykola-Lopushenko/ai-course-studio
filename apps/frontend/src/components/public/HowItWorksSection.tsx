import { motion } from "motion/react";
import { HOW_IT_WORKS_CONTENT, revealProps, SECTION_IDS } from "./landingContent";

/** Four reviewed stages as a semantic ordered list: horizontal from `lg`, vertical below. */
export function HowItWorksSection({ reduceMotion }: { reduceMotion: boolean }) {
  const { heading, body, steps } = HOW_IT_WORKS_CONTENT;
  return (
    <section
      id={SECTION_IDS.howItWorks}
      aria-labelledby="how-heading"
      className="scroll-mt-24 border-t border-border-subtle bg-muted/20 px-gutter py-20 sm:py-28"
    >
      <div className="mx-auto w-full max-w-[1280px]">
        <div className="mx-auto max-w-2xl text-center">
          <h2 id="how-heading" className="text-balance text-3xl font-semibold tracking-tight sm:text-4xl">
            {heading}
          </h2>
          <p className="mt-4 text-base leading-relaxed text-muted-foreground sm:text-lg">{body}</p>
        </div>

        <ol className="mt-14 grid gap-10 sm:grid-cols-2 lg:grid-cols-4 lg:gap-8">
          {steps.map((step, index) => (
            <motion.li key={step.title} {...revealProps(reduceMotion, index * 0.05)} className="relative flex gap-5 lg:flex-col lg:gap-4">
              {index < steps.length - 1 && (
                <span
                  aria-hidden="true"
                  className="absolute left-5 top-12 h-[calc(100%-1rem)] w-px bg-border sm:hidden lg:left-14 lg:top-5 lg:block lg:h-px lg:w-[calc(100%-3rem)]"
                />
              )}
              <span
                aria-hidden="true"
                className="relative z-10 flex h-10 w-10 shrink-0 items-center justify-center rounded-full border border-border-control bg-surface text-sm font-semibold text-primary"
              >
                {index + 1}
              </span>
              <div className="min-w-0">
                <h3 className="text-lg font-semibold leading-snug">{step.title}</h3>
                <p className="mt-2 text-[15px] leading-relaxed text-muted-foreground">{step.body}</p>
              </div>
            </motion.li>
          ))}
        </ol>
      </div>
    </section>
  );
}
