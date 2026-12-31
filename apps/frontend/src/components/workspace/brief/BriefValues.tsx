import { ENUM_FIELD_KEYS, formatHours, humanizeEnumText, humanizeKey } from "./briefModel";

const WRAP = "min-w-0 break-words [overflow-wrap:anywhere]";

function isHttpUrl(text: string): boolean {
  return /^https?:\/\/\S+$/i.test(text);
}

/** Generic, defensive renderer for a value of unknown shape. Never throws, never hides content. */
export function GenericValue({ value, enumLike = false }: { value: unknown; enumLike?: boolean }) {
  if (value === null || value === undefined || value === "") {
    return <span className="text-muted-foreground">Not specified</span>;
  }
  if (typeof value === "boolean") return <>{value ? "Yes" : "No"}</>;
  if (typeof value === "string") {
    if (isHttpUrl(value)) {
      return (
        <a href={value} target="_blank" rel="noopener noreferrer" className="text-primary underline underline-offset-2">
          {value}
        </a>
      );
    }
    return <span className="whitespace-pre-wrap">{enumLike ? humanizeEnumText(value) : value}</span>;
  }
  if (typeof value === "number") return <>{value}</>;
  if (Array.isArray(value)) {
    // An explicitly stored EMPTY list: say what it is. "None" read like a decision (or a missing value) it is not.
    if (value.length === 0) return <span className="text-muted-foreground">No items</span>;
    return (
      <ul className="list-disc space-y-1 pl-5">
        {value.map((item, idx) => (
          <li key={idx} className={WRAP}>
            <GenericValue value={item} />
          </li>
        ))}
      </ul>
    );
  }
  if (typeof value === "object") return <GenericObject value={value as Record<string, unknown>} />;
  return <>{String(value)}</>;
}

/** Key/value rendering for an object whose shape isn't anticipated. */
export function GenericObject({ value }: { value: Record<string, unknown> }) {
  const entries = Object.entries(value);
  if (entries.length === 0) return <span className="text-muted-foreground">No details</span>;
  return (
    <dl className="flex flex-col gap-2">
      {entries.map(([k, v]) => (
        <div key={k} className="flex flex-col gap-0.5">
          <dt className="text-sm font-medium text-muted-foreground">{humanizeKey(k)}</dt>
          <dd className={`text-base ${WRAP}`}>
            <GenericValue value={v} />
          </dd>
        </div>
      ))}
    </dl>
  );
}

/** One labelled field: label above value, so long values wrap instead of squeezing a label column. */
export function BriefField({ fieldKey, value, label }: { fieldKey: string; value: unknown; label?: string }) {
  const formatted = fieldKey === "estimatedLengthHours" && typeof value === "number" ? formatHours(value) : value;
  return (
    <div className="flex flex-col gap-0.5">
      <dt className="text-sm font-medium text-muted-foreground">{label ?? humanizeKey(fieldKey)}</dt>
      <dd className={`text-base ${WRAP}`}>
        <GenericValue value={formatted} enumLike={ENUM_FIELD_KEYS.has(fieldKey)} />
      </dd>
    </div>
  );
}

export function BriefFieldList({ entries }: { entries: Array<{ key: string; value: unknown }> }) {
  return (
    <dl className="flex flex-col gap-4">
      {entries.map((e) => (
        <BriefField key={e.key} fieldKey={e.key} value={e.value} />
      ))}
    </dl>
  );
}
