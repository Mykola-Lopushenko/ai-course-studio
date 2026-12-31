import { motion } from "motion/react";
import { FEATURES_CONTENT, revealProps, SECTION_IDS } from "./landingContent";

/** An editorial list (not a card grid): a heading column beside ruled feature rows. */
export function FeaturesSection({ reduceMotion }: { reduceMotion: boolean }) {
  const { heading, body, features } = FEATURES_CONTENT;
  return (
    <section id={SECTION_IDS.features} aria-labelledby="features-heading" className="scroll-mt-24 px-gutter py-20 sm:py-28">
      <div className="mx-auto grid w-full max-w-[1280px] gap-12 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.6fr)] lg:gap-20">
        <div>
          <h2 id="features-heading" className="text-balance text-3xl font-semibold tracking-tight sm:text-4xl">
            {heading}
          </h2>
          <p className="mt-4 max-w-md text-base leading-relaxed text-muted-foreground sm:text-lg">{body}</p>
        </div>

        <ul className="divide-y divide-border-subtle border-y border-border-subtle">
          {features.map((feature, index) => (
            <motion.li key={feature.title} {...revealProps(reduceMotion, index * 0.04)} className="flex gap-4 py-6 sm:gap-5">
              <span aria-hidden="true" className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary">
                <feature.Icon className="h-5 w-5" />
              </span>
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                  <h3 className="text-lg font-semibold leading-snug">{feature.title}</h3>
                  {feature.tag && (
                    <span className="rounded-full bg-muted px-2.5 py-0.5 text-xs font-medium text-muted-foreground">{feature.tag}</span>
                  )}
                </div>
                <p className="mt-1.5 text-[15px] leading-relaxed text-muted-foreground">{feature.body}</p>
              </div>
            </motion.li>
          ))}
        </ul>
      </div>
    </section>
  );
}
