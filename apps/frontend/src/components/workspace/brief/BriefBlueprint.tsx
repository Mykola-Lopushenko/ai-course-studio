import { IconListNumbered, IconSearch, IconSliders, IconUsers } from "@/components/icons";
import { BriefDisclosure } from "./BriefDisclosure";
import { BriefFieldList, GenericValue } from "./BriefValues";
import { summarizeEntries, summarizeOutcomes, truncate, type BriefModel } from "./briefModel";

/** Expandable semantic cards. A card exists only when the stored content supports it. */
export function BriefBlueprint({ model, hideOutcomes = false }: { model: BriefModel; hideOutcomes?: boolean }) {
  // UX-3C.5C/5D: when the editable Learning Outcomes section is shown it OWNS the outcomes; the read-only card is then not repeated.
  const { audience, teaching, research } = model;
  const outcomes = hideOutcomes ? null : model.outcomes;
  const hasCards = audience !== null || outcomes !== null || teaching.length > 0 || research.length > 0;
  if (!hasCards) return null;
  return (
    <section aria-labelledby="brief-blueprint-title" className="flex flex-col gap-4">
      <h2 id="brief-blueprint-title" className="text-xl font-semibold">
        Course blueprint
      </h2>
      <div className="grid grid-cols-1 items-start gap-4 xl:grid-cols-2">
        {audience !== null && (
          <div id="brief-section-audience" tabIndex={-1} className="scroll-mt-32 focus:outline-none">
          <BriefDisclosure title="Audience" icon={<IconUsers className="h-5 w-5" />} summary={truncate(audience)}>
            <p className="whitespace-pre-wrap break-words text-base [overflow-wrap:anywhere]">{audience}</p>
          </BriefDisclosure>
          </div>
        )}
        {outcomes !== null && (
          <div id="brief-section-outcomes" tabIndex={-1} className="scroll-mt-32 focus:outline-none">
          <BriefDisclosure title="Learning outcomes" icon={<IconListNumbered className="h-5 w-5" />} summary={summarizeOutcomes(outcomes)}>
            <ol className="list-decimal space-y-2 pl-6 text-base">
              {outcomes.map((item, idx) => (
                <li key={idx} className="break-words [overflow-wrap:anywhere]">
                  <GenericValue value={item} />
                </li>
              ))}
            </ol>
          </BriefDisclosure>
          </div>
        )}
        {teaching.length > 0 && (
          <div id="brief-section-teaching" tabIndex={-1} className="scroll-mt-32 focus:outline-none">
          <BriefDisclosure title="Teaching approach" icon={<IconSliders className="h-5 w-5" />} summary={summarizeEntries(teaching)}>
            <BriefFieldList entries={teaching} />
          </BriefDisclosure>
          </div>
        )}
        {research.length > 0 && (
          <div id="brief-section-research" tabIndex={-1} className="scroll-mt-32 focus:outline-none">
          <BriefDisclosure title="Research preferences" icon={<IconSearch className="h-5 w-5" />} summary={summarizeEntries(research)}>
            <BriefFieldList entries={research} />
          </BriefDisclosure>
          </div>
        )}
      </div>
    </section>
  );
}
