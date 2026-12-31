import { useEffect, useRef } from "react";
import type { ClipboardEvent, KeyboardEvent } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { IconPlus, IconX } from "@/components/icons";
import { newRowId, type ListRow } from "./intakeModel";

export interface ListFieldProps {
  /** Base id: the first input is `id` itself (so a list-level error can focus it); further rows are `${id}-${rowId}`. */
  id: string;
  label: string;
  /** Singular noun for the rows and buttons, e.g. "learning outcome". */
  itemLabel: string;
  rows: ListRow[];
  onChange: (rows: ListRow[]) => void;
  required?: boolean;
  /** At least this many rows are always shown (a required list keeps one empty input to type into). */
  minRows?: number;
  helper?: string;
  placeholder?: string;
  inputType?: "text" | "url";
  /** Error about the list as a whole ("Add at least one learning outcome"). */
  error?: string;
  /** Errors about single rows, by row id. */
  rowErrors?: Record<string, string>;
  addLabel?: string;
  /** Draws each entry's position as a quiet numeral beside it (decorative: the input's accessible name already carries the position). */
  numbered?: boolean;
  /**
   * Edit each entry in a text area that grows with its text, so a long sentence stays readable while typing. Same value, same name, same keyboard
   * behaviour as the single-line input (Enter still adds a row below, a multi-line paste still becomes one row per line); an entry never contains a line break.
   */
  multiline?: boolean;
}

/** Sizes a text area to its content (no inner scrollbar, no manual resizing). */
function growToFit(element: HTMLTextAreaElement) {
  element.style.height = "auto";
  if (element.scrollHeight > 0) element.style.height = `${element.scrollHeight}px`;
}

const inputId = (id: string, rows: ListRow[], index: number) => (index === 0 ? id : `${id}-${rows[index]!.id}`);

/**
 * Editable list: one input per entry with keyboard-accessible Add / Remove buttons. Rows have STABLE ids, so typing,
 * inserting and removing never remount or swap inputs, and nothing is deleted behind the user's back: blank rows are
 * simply left out when the form is saved. Enter in a row adds a new row below it (it does not submit anything), and a
 * multi-line paste becomes one row per line.
 */
export function ListField({
  id,
  label,
  itemLabel,
  rows,
  onChange,
  required,
  minRows = 0,
  helper,
  placeholder,
  inputType = "text",
  error,
  rowErrors,
  addLabel,
  numbered = false,
  multiline = false,
}: ListFieldProps) {
  const refs = useRef(new Map<string, HTMLInputElement | HTMLTextAreaElement>());
  const addButton = useRef<HTMLButtonElement>(null);
  const focusRowId = useRef<string | null>(null);
  const describedBy = [error ? `${id}-error` : null, helper ? `${id}-helper` : null].filter(Boolean).join(" ") || undefined;

  // Move focus to a row that was just added (or to the neighbour of a removed one) once it has rendered.
  useEffect(() => {
    const target = focusRowId.current;
    if (target === null) return;
    focusRowId.current = null;
    if (target === "add") addButton.current?.focus();
    else refs.current.get(target)?.focus();
  });

  function update(rowId: string, value: string) {
    onChange(rows.map((row) => (row.id === rowId ? { ...row, value } : row)));
  }

  function addAfter(index: number) {
    const row = { id: newRowId(), value: "" };
    focusRowId.current = row.id;
    onChange([...rows.slice(0, index + 1), row, ...rows.slice(index + 1)]);
  }

  /**
   * Several lines pasted at once (a list copied from a document) become one row each instead of being run together into a
   * single entry. An empty row takes the first line itself; a row that already holds text is left alone and the lines are
   * inserted as new rows after it.
   */
  function pasteLines(index: number, lines: string[]) {
    const current = rows[index]!;
    const takesFirst = current.value.trim() === "";
    const added = (takesFirst ? lines.slice(1) : lines).map((value) => ({ id: newRowId(), value }));
    const head = takesFirst ? rows.map((row, position) => (position === index ? { ...row, value: lines[0]! } : row)) : rows;
    focusRowId.current = added.length > 0 ? added[added.length - 1]!.id : current.id;
    onChange([...head.slice(0, index + 1), ...added, ...head.slice(index + 1)]);
  }

  function remove(index: number) {
    const next = rows.filter((_, position) => position !== index);
    const padded = next.length < minRows ? [...next, { id: newRowId(), value: "" }] : next;
    const neighbour = padded[Math.min(index, padded.length - 1)];
    focusRowId.current = neighbour ? neighbour.id : "add";
    onChange(padded);
  }

  return (
    <fieldset aria-describedby={describedBy} className="flex min-w-0 flex-col gap-2">
      <legend className="mb-1 flex items-center gap-1 text-[15px] font-semibold leading-snug tracking-[0.005em]">
        {label}
        {required && (
          <span className="text-danger" aria-hidden="true">
            *
          </span>
        )}
      </legend>
      <ul className="flex list-none flex-col gap-3 p-0">
        {rows.map((row, index) => {
          const rowError = rowErrors?.[row.id];
          const position = index + 1;
          const name = `${itemLabel[0]!.toUpperCase()}${itemLabel.slice(1)} ${position}`;
          const isOnlyEmptyRow = rows.length === 1 && row.value === "" && minRows >= 1;
          return (
            <li key={row.id} className="flex flex-col gap-1.5">
              <div className="flex items-start gap-2">
                {numbered && (
                  <span aria-hidden="true" className="mt-2.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-primary/30 bg-primary/10 text-[13px] font-semibold tabular-nums text-primary">
                    {position}
                  </span>
                )}
                {(() => {
                  const shared = {
                    id: inputId(id, rows, index),
                    ref: (element: HTMLInputElement | HTMLTextAreaElement | null) => {
                      if (element) refs.current.set(row.id, element);
                      else refs.current.delete(row.id);
                    },
                    autoComplete: "off",
                    "aria-label": name,
                    "aria-required": required && index === 0 ? true : undefined,
                    "aria-invalid": rowError || (error && index === 0) ? true : undefined,
                    "aria-describedby": rowError ? `${id}-${row.id}-error` : index === 0 ? describedBy : undefined,
                    placeholder: index === 0 ? placeholder : undefined,
                    value: row.value,
                  };
                  const onPaste = (event: ClipboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
                    const text = event.clipboardData.getData("text");
                    if (!/[\r\n]/.test(text)) return;
                    const lines = text
                      .split(/\r\n|\n|\r/)
                      .map((line) => line.trim())
                      .filter((line) => line !== "");
                    if (lines.length < 2) return;
                    event.preventDefault();
                    pasteLines(index, lines);
                  };
                  const onKeyDown = (event: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      if (row.value.trim() !== "") addAfter(index);
                    }
                  };
                  return multiline ? (
                    <Textarea
                      {...shared}
                      ref={(element) => {
                        shared.ref(element);
                        if (element) growToFit(element);
                      }}
                      rows={1}
                      className="min-h-[3rem] min-w-0 flex-1 resize-none overflow-hidden text-[16px] leading-[1.6]"
                      onChange={(event) => {
                        update(row.id, event.target.value.replace(/[\r\n]+/g, " "));
                        growToFit(event.target);
                      }}
                      onPaste={onPaste}
                      onKeyDown={onKeyDown}
                    />
                  ) : (
                    <Input
                      {...shared}
                      type={inputType}
                      inputMode={inputType === "url" ? "url" : undefined}
                      className="min-w-0 flex-1 text-[16px]"
                      onChange={(event) => update(row.id, event.target.value)}
                      onPaste={onPaste}
                      onKeyDown={onKeyDown}
                    />
                  );
                })()}
                {!isOnlyEmptyRow && (
                  <Button type="button" variant="ghost" size="icon" aria-label={`Remove ${itemLabel} ${position}`} onClick={() => remove(index)} className="text-muted-foreground hover:text-foreground">
                    <IconX aria-hidden="true" className="h-5 w-5" />
                  </Button>
                )}
              </div>
              {rowError && (
                <p id={`${id}-${row.id}-error`} className="text-[14px] font-medium text-danger">
                  {rowError}
                </p>
              )}
            </li>
          );
        })}
      </ul>
      <div>
        <Button ref={addButton} type="button" variant="ghost" onClick={() => addAfter(rows.length - 1)} className="w-full justify-start text-foreground-secondary sm:w-auto">
          <IconPlus aria-hidden="true" className="h-4 w-4" />
          {addLabel ?? `Add ${itemLabel}`}
        </Button>
      </div>
      {error ? (
        <p id={`${id}-error`} className="text-[14px] font-medium text-danger">
          {error}
        </p>
      ) : helper ? (
        <p id={`${id}-helper`} className="text-[14px] leading-relaxed text-muted-foreground">
          {helper}
        </p>
      ) : null}
    </fieldset>
  );
}
