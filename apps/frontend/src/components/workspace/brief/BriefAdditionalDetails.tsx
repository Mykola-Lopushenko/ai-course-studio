import { BriefDisclosure } from "./BriefDisclosure";
import { BriefField, BriefFieldList, GenericValue } from "./BriefValues";
import { adoptedRecommendationLabel, type BriefModel } from "./briefModel";

function Group({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <h3 className="text-base font-semibold">{title}</h3>
      {children}
    </div>
  );
}

/** Everything stored that the hero and blueprint did not present. Read-only; nothing is repeated from above. */
export function BriefAdditionalDetails({ model, recommendationSummaries }: { model: BriefModel; /** key -> the recommendation's own summary (from the analysis stored with this version), when known. */ recommendationSummaries?: Readonly<Record<string, string>> }) {
  const { extras, adoptedRecommendations, clarificationAnswers, adoptedResearchClaims, unknown } = model;
  const answers = clarificationAnswers ?? [];
  const claims = adoptedResearchClaims ?? [];
  const parts = [
    ...extras.map((e) => e.title),
    adoptedRecommendations.length > 0 ? "Accepted recommendations" : null,
    answers.length > 0 ? "Clarification answers" : null,
    claims.length > 0 ? "Incorporated research claims" : null,
    unknown.length > 0 ? "Other details" : null,
  ].filter((p): p is string => p !== null);
  if (parts.length === 0) return null;

  return (
    <BriefDisclosure title="Additional course details" summary={parts.join(", ")} headingLevel={2}>
      <div className="flex flex-col gap-6">
        {extras.map((section) => (
          <Group key={section.id} title={section.title}>
            <BriefFieldList entries={section.entries} />
          </Group>
        ))}
        {adoptedRecommendations.length > 0 && (
          <Group title="Accepted recommendations">
            <dl className="flex flex-col gap-4">
              {adoptedRecommendations.map((e, idx) => (
                <BriefField key={e.key} fieldKey={e.key} value={e.value} label={adoptedRecommendationLabel(e.key, recommendationSummaries, idx + 1)} />
              ))}
            </dl>
          </Group>
        )}
        {answers.length > 0 && (
          <Group title="Clarification answers">
            <ul className="flex flex-col gap-3">
              {answers.map((entry, idx) => {
                const pair = typeof entry === "object" && entry !== null ? (entry as { question?: unknown; answer?: unknown }) : null;
                if (!pair) {
                  return (
                    <li key={idx} className="min-w-0 break-words [overflow-wrap:anywhere]">
                      <GenericValue value={entry} />
                    </li>
                  );
                }
                return (
                  <li key={idx} className="min-w-0 rounded-md bg-muted/40 p-3">
                    <p className="break-words text-base font-medium [overflow-wrap:anywhere]">
                      <GenericValue value={pair.question} />
                    </p>
                    <p className="mt-1 break-words text-base text-foreground-secondary [overflow-wrap:anywhere]">
                      {typeof pair.answer === "string" && pair.answer !== "" ? (
                        <span className="whitespace-pre-wrap">{pair.answer}</span>
                      ) : pair.answer === null || pair.answer === undefined || pair.answer === "" ? (
                        <span className="italic">No answer given</span>
                      ) : (
                        <GenericValue value={pair.answer} />
                      )}
                    </p>
                  </li>
                );
              })}
            </ul>
          </Group>
        )}
        {claims.length > 0 && (
          <Group title="Incorporated research claims">
            <ul className="list-disc space-y-1 pl-6 text-base">
              {claims.map((claim, idx) => (
                <li key={idx} className="break-words [overflow-wrap:anywhere]">
                  <GenericValue value={claim} />
                </li>
              ))}
            </ul>
          </Group>
        )}
        {unknown.length > 0 && (
          <Group title="Other details">
            <BriefFieldList entries={unknown.map((u) => ({ key: u.key, value: u.value }))} />
          </Group>
        )}
      </div>
    </BriefDisclosure>
  );
}
