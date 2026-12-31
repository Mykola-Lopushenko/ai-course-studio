import { useEffect, useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { IconPlus, IconX } from "@/components/icons";
import { GenericValue } from "./BriefValues";
import { humanizeKey } from "./briefModel";
import { editableKind, numberErrors, numberTextFor, parseNumberText, sameValue, valueNumberProblem } from "./recommendationEditorModel";

export interface RecommendationValueEditorProps {
  /** The value this edit starts from (saved edit, else suggestion). It is never mutated, and it is what "unchanged" is measured against. */
  initial: Record<string, unknown>;
  isSaving: boolean;
  /** Another Brief request is in flight (they are serialized), so saving is unavailable until it settles. */
  blocked: boolean;
  /** Inline error from the last failed save; the draft is kept so the user can retry. */
  error: string | null;
  onSave: (value: Record<string, unknown>) => void;
  onCancel: () => void;
  /**
   * Reports whether this editor holds UNSAVED changes (a changed value, or a number entry that is not yet valid). An open but untouched editor is not dirty.
   * It reports false when the editor unmounts (saved, cancelled, filtered out of existence, version switched), so a registration can never outlive its editor.
   */
  onDirtyChange?: (dirty: boolean) => void;
}

/**
 * Structured editor for one recommendation value. The draft is a copy of the WHOLE object and only the property being edited is replaced,
 * so unknown properties, nulls, nested values, false and 0 are always sent back unchanged. Properties the editor cannot edit safely
 * (nested objects, mixed lists, null) are shown read-only. There is no raw-JSON view: the stored JSON stays an internal format.
 */
export function RecommendationValueEditor({ initial, isSaving, blocked, error, onSave, onCancel, onDirtyChange }: RecommendationValueEditorProps) {
  const uid = useId();
  const [draft, setDraft] = useState<Record<string, unknown>>(() => ({ ...initial }));
  const [numberText, setNumberText] = useState<Record<string, string>>(() => numberTextFor(initial));

  const fieldErrors = numberErrors(draft, numberText);
  const hasFieldErrors = Object.keys(fieldErrors).length > 0;
  // Defence in depth: the draft itself must hold only numbers that will be sent exactly (a stored value can be unsafe even if untouched).
  const valueProblem = valueNumberProblem(draft);
  const hasErrors = hasFieldErrors || valueProblem !== null;
  // Clean state: the draft equals what the edit started from, so there is nothing meaningful to save. Reverting a change returns to it.
  const unchanged = sameValue(draft, initial);
  const dirty = !unchanged || hasFieldErrors;
  useEffect(() => {
    onDirtyChange?.(dirty);
    return () => onDirtyChange?.(false);
  }, [dirty, onDirtyChange]);

  function setProperty(key: string, value: unknown) {
    setDraft({ ...draft, [key]: value });
  }

  function onNumberChange(key: string, text: string) {
    setNumberText((previous) => ({ ...previous, [key]: text }));
    const parsed = parseNumberText(text);
    // An unparseable entry leaves the stored number untouched; the field error blocks Save until it is fixed.
    if (parsed !== null) setProperty(key, parsed);
  }

  const entries = Object.entries(draft);
  const saveDisabled = isSaving || blocked || hasErrors || unchanged;

  return (
    <div className="flex flex-col gap-4">
      <fieldset disabled={isSaving} className="flex min-w-0 flex-col gap-4 border-0 p-0">
        <legend className="sr-only">Edit recommendation value</legend>
        {entries.map(([key, value]) => {
          const id = `${uid}-${key}`;
          const label = humanizeKey(key);
          const kind = editableKind(value);
          const errorId = `${id}-error`;
          if (kind === "number") {
            const error = fieldErrors[key];
            return (
              <div key={key} className="flex flex-col gap-1.5">
                <label htmlFor={id} className="text-base font-medium">
                  {label}
                </label>
                <Input
                  id={id}
                  inputMode="decimal"
                  className="max-w-xs"
                  value={numberText[key] ?? String(value)}
                  aria-invalid={error ? true : undefined}
                  aria-describedby={error ? errorId : undefined}
                  onChange={(event) => onNumberChange(key, event.target.value)}
                />
                {error && (
                  <p id={errorId} className="text-sm text-danger">
                    {error}
                  </p>
                )}
              </div>
            );
          }
          if (kind === "string") {
            const multiline = (value as string).length > 80 || (value as string).includes("\n");
            return (
              <div key={key} className="flex flex-col gap-1.5">
                <label htmlFor={id} className="text-base font-medium">
                  {label}
                </label>
                {multiline ? (
                  <Textarea id={id} value={value as string} rows={4} onChange={(event) => setProperty(key, event.target.value)} />
                ) : (
                  <Input id={id} value={value as string} onChange={(event) => setProperty(key, event.target.value)} />
                )}
              </div>
            );
          }
          if (kind === "boolean") {
            return (
              <label key={key} htmlFor={id} className="flex min-h-11 items-center gap-3 text-base font-medium">
                <input
                  id={id}
                  type="checkbox"
                  className="h-5 w-5 accent-[hsl(var(--primary))]"
                  checked={value as boolean}
                  onChange={(event) => setProperty(key, event.target.checked)}
                />
                {label}
              </label>
            );
          }
          if (kind === "stringList") {
            const items = value as string[];
            return (
              <div key={key} role="group" aria-label={label} className="flex flex-col gap-2">
                <span className="text-base font-medium">{label}</span>
                {items.map((item, index) => (
                  <div key={index} className="flex items-center gap-2">
                    <Input
                      aria-label={`${label} item ${index + 1}`}
                      value={item}
                      onChange={(event) => setProperty(key, items.map((v, i) => (i === index ? event.target.value : v)))}
                    />
                    <Button
                      type="button"
                      variant="ghost"
                      aria-label={`Remove ${label} item ${index + 1}`}
                      onClick={() => setProperty(key, items.filter((_, i) => i !== index))}
                    >
                      <IconX className="h-4 w-4" />
                    </Button>
                  </div>
                ))}
                <Button type="button" variant="outline" className="w-fit" onClick={() => setProperty(key, [...items, ""])}>
                  <IconPlus className="h-4 w-4" /> Add item
                </Button>
              </div>
            );
          }
          // null and anything else is kept exactly as stored and shown read-only.
          return (
            <div key={key} className="flex flex-col gap-1">
              <span className="text-base font-medium">{label}</span>
              <div className="break-words text-base text-foreground-secondary [overflow-wrap:anywhere]">
                {kind === "null" ? <span className="text-muted-foreground">Not set</span> : <GenericValue value={value} />}
              </div>
              <span className="text-sm text-muted-foreground">This part can't be edited here. It is kept as it is.</span>
            </div>
          );
        })}
      </fieldset>

      {valueProblem && <p className="text-sm text-danger">{valueProblem} Replace it with a number that can be stored exactly.</p>}
      {error && (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      )}
      {hasErrors && !isSaving && (
        <p id={`${uid}-save-hint`} className="text-sm text-muted-foreground">
          Save is paused until the problem above is fixed.
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button disabled={saveDisabled} aria-busy={isSaving || undefined} aria-describedby={hasErrors && !isSaving ? `${uid}-save-hint` : undefined} onClick={() => onSave(draft)}>
          {isSaving ? "Saving…" : "Save changes"}
        </Button>
        <Button variant="outline" disabled={isSaving} onClick={onCancel}>
          Cancel
        </Button>
        {dirty && !isSaving && <span className="self-center text-sm text-foreground-secondary">Unsaved changes</span>}
      </div>
    </div>
  );
}
