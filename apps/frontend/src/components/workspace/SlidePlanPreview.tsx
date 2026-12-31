import type {
  PlanNarrationRef,
  PlanRelation,
  PlanSourceRef,
  PlanVisualElement,
  Slide,
} from "@ai-course-builder/shared";
import { Badge } from "@/components/ui/badge";

/**
 * Structural (NOT visual) preview of stored Slide Plan v2 slides. It prints exactly what the server returned -
 * order, ids, title, layout intent, elements with their provenance, source quotes, declared relations and narration
 * references - and nothing it would have to invent (no fonts, colours or images). Every value is rendered as React
 * text, so stored content can never inject markup or script. Anything that does not have the expected shape falls
 * back to an escaped JSON dump instead of being dropped or guessed at.
 */

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function Fallback({ label, value }: { label: string; value: unknown }) {
  let text: string;
  try {
    text = JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    text = "[unreadable value]";
  }
  return (
    <div className="rounded-md border border-dashed border-warning/60 px-3 py-2 text-xs">
      <p className="font-medium text-warning">{label}</p>
      <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-words text-muted-foreground">
        {text.length > 2000 ? `${text.slice(0, 2000)}…` : text}
      </pre>
    </div>
  );
}

function Sources({ sources }: { sources: readonly PlanSourceRef[] | undefined }) {
  if (!sources || sources.length === 0) return null;
  return (
    <ul className="mt-1 space-y-1" aria-label="Source references">
      {sources.map((s, i) =>
        isRecord(s) && typeof s.sectionId === "string" && typeof s.quote === "string" ? (
          <li key={i} className="border-l-2 border-border pl-2 text-xs text-muted-foreground">
            <span className="font-mono">Source: section {s.sectionId}</span>
            <q className="ml-1 italic">{s.quote}</q>
          </li>
        ) : (
          <li key={i}>
            <Fallback label="Unreadable source reference" value={s} />
          </li>
        ),
      )}
    </ul>
  );
}

function ElementRow({ element }: { element: PlanVisualElement }) {
  if (
    !isRecord(element) ||
    typeof element.id !== "string" ||
    typeof element.type !== "string" ||
    (element.text != null && typeof element.text !== "string")
  )
    return <Fallback label="Element could not be previewed" value={element} />;
  return (
    <li className="rounded-md border border-border px-3 py-2" data-element-id={element.id}>
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className="font-mono text-muted-foreground">{element.id}</span>
        <Badge variant="muted">{element.type}</Badge>
        <Badge variant="muted">{element.provenance}</Badge>
        {typeof element.readingOrder === "number" && (
          <span className="text-muted-foreground">order {element.readingOrder}</span>
        )}
      </div>
      {element.text ? (
        <p className="mt-1 text-sm">{element.text}</p>
      ) : (
        <p className="mt-1 text-xs italic text-muted-foreground">
          {element.type === "decorative-shape" ? "Decorative shape (no text)" : "No text"}
        </p>
      )}
      <Sources sources={element.sources} />
    </li>
  );
}

function RelationRow({ relation }: { relation: PlanRelation }) {
  if (
    !isRecord(relation) ||
    typeof relation.id !== "string" ||
    typeof relation.from !== "string" ||
    typeof relation.to !== "string"
  )
    return <Fallback label="Relation could not be previewed" value={relation} />;
  return (
    <li className="text-xs" data-relation-id={relation.id}>
      <span className="font-mono">{relation.id}</span>:{" "}
      <span className="font-mono">{relation.from}</span>{" "}
      <Badge variant="muted">{String(relation.type)}</Badge>{" "}
      <span className="font-mono">{relation.to}</span>
      <Sources sources={relation.support} />
    </li>
  );
}

function NarrationRow({ narration }: { narration: PlanNarrationRef }) {
  if (!isRecord(narration) || typeof narration.sectionId !== "string")
    return <Fallback label="Narration reference could not be previewed" value={narration} />;
  return (
    <li className="text-xs">
      <span className="font-mono">section {narration.sectionId}</span>{" "}
      <Badge variant="muted">{String(narration.mode)}</Badge>
      {narration.reuse ? <Badge variant="warning">reused</Badge> : null}
      {typeof narration.quote === "string" && <q className="ml-1 italic">{narration.quote}</q>}
    </li>
  );
}

function SlideBlock({ slide, index }: { slide: Slide; index: number }) {
  if (
    !isRecord(slide) ||
    typeof slide.id !== "string" ||
    typeof slide.title !== "string" ||
    !isRecord(slide.mapping)
  )
    return <Fallback label={`Slide ${index + 1} could not be previewed`} value={slide} />;
  const plan = slide.plan;
  return (
    <article
      className="flex flex-col gap-3 rounded-md border border-border p-4"
      aria-label={`Slide ${slide.order}`}
      data-slide-id={slide.id}
    >
      <header className="flex flex-wrap items-center gap-2">
        <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full border border-border text-xs text-muted-foreground">
          {slide.order}
        </span>
        <h5 className="text-sm font-semibold">{slide.title}</h5>
        <span className="font-mono text-xs text-muted-foreground">{slide.id}</span>
        {plan && <Badge variant="muted">layout: {plan.layoutIntent}</Badge>}
        <span className="text-xs text-muted-foreground">
          maps to section <span className="font-mono">{String(slide.mapping.scriptSectionId)}</span>
        </span>
      </header>

      {!plan ? (
        <p className="text-sm text-muted-foreground">
          This slide carries no Slide Plan v2 data, so there is no structured content to preview.
        </p>
      ) : !isRecord(plan.title) || !Array.isArray(plan.elements) ? (
        <Fallback label="Plan could not be previewed" value={plan} />
      ) : (
        <>
          <div>
            <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
              Plan title
            </p>
            <p className="text-sm">{String(plan.title.text)}</p>
            <Badge variant="muted">{String(plan.title.provenance)}</Badge>
            <Sources sources={plan.title.sources} />
          </div>
          <div>
            <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
              Elements ({plan.elements.length})
            </p>
            {plan.elements.length === 0 ? (
              <p className="text-xs text-muted-foreground">No elements.</p>
            ) : (
              <ul className="mt-1 space-y-2">
                {plan.elements.map((el, i) => (
                  <ElementRow key={i} element={el} />
                ))}
              </ul>
            )}
          </div>
          {plan.relations && plan.relations.length > 0 && (
            <div>
              <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                Relationships
              </p>
              <ul className="mt-1 space-y-1">
                {plan.relations.map((r, i) => (
                  <RelationRow key={i} relation={r} />
                ))}
              </ul>
            </div>
          )}
          {plan.narration && plan.narration.length > 0 && (
            <div>
              <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                Narration covers
              </p>
              <ul className="mt-1 space-y-1">
                {plan.narration.map((n, i) => (
                  <NarrationRow key={i} narration={n} />
                ))}
              </ul>
            </div>
          )}
        </>
      )}
    </article>
  );
}

export function SlidePlanPreview({ slides }: { slides: readonly Slide[] }) {
  if (!Array.isArray(slides))
    return <Fallback label="Slides could not be previewed" value={slides} />;
  if (slides.length === 0)
    return <p className="text-sm text-muted-foreground">This plan has no slides.</p>;
  return (
    <div className="flex flex-col gap-3">
      {slides.map((slide, i) => (
        <SlideBlock
          key={isRecord(slide) && typeof slide.id === "string" ? slide.id : i}
          slide={slide}
          index={i}
        />
      ))}
    </div>
  );
}
