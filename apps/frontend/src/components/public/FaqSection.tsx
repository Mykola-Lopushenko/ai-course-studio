import { FAQ_CONTENT, SECTION_IDS } from "./landingContent";

/**
 * Native disclosure widgets: `<details>`/`<summary>` give keyboard operation
 * and expanded state for free, so no ARIA or JavaScript is added.
 */
export function FaqSection() {
  return (
    <section id={SECTION_IDS.faq} aria-labelledby="faq-heading" className="scroll-mt-24 px-gutter py-20 sm:py-28">
      <div className="mx-auto w-full max-w-3xl">
        <h2 id="faq-heading" className="text-balance text-center text-3xl font-semibold tracking-tight sm:text-4xl">
          {FAQ_CONTENT.heading}
        </h2>
        <div className="mt-10 flex flex-col gap-3">
          {FAQ_CONTENT.items.map((item) => (
            <details
              key={item.question}
              className="group rounded-xl border border-border bg-surface px-5 py-1 transition-colors open:border-border-strong"
            >
              <summary className="flex min-h-12 cursor-pointer list-none items-center justify-between gap-4 rounded-md py-3 text-base font-medium marker:content-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 [&::-webkit-details-marker]:hidden">
                <span>{item.question}</span>
                <span
                  aria-hidden="true"
                  className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground transition-transform group-open:rotate-45"
                >
                  +
                </span>
              </summary>
              <p className="pb-4 text-[15px] leading-relaxed text-muted-foreground">{item.answer}</p>
            </details>
          ))}
        </div>
      </div>
    </section>
  );
}
