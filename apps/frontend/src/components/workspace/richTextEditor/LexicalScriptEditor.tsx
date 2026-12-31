import { useEffect, useMemo, type Ref } from "react";
import { LexicalComposer } from "@lexical/react/LexicalComposer";
import type { InitialConfigType } from "@lexical/react/LexicalComposer";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import { RichTextPlugin } from "@lexical/react/LexicalRichTextPlugin";
import { ContentEditable } from "@lexical/react/LexicalContentEditable";
import { HistoryPlugin } from "@lexical/react/LexicalHistoryPlugin";
import { ListPlugin } from "@lexical/react/LexicalListPlugin";
import { OnChangePlugin } from "@lexical/react/LexicalOnChangePlugin";
import { EditorRefPlugin } from "@lexical/react/LexicalEditorRefPlugin";
import { LexicalErrorBoundary } from "@lexical/react/LexicalErrorBoundary";
import type { LexicalEditor } from "lexical";
import type { RichTextDoc } from "@ai-course-builder/shared";
import { cn } from "@/lib/utils";
import { SCRIPT_EDITOR_NODES } from "./nodes";
import { $exportRichTextDoc, $importRichTextDoc } from "./adapter";
import { Toolbar, type AiEditRequestPayload } from "./Toolbar";

/**
 * TASK "REPLACE CUSTOM TEXTAREA RICH-TEXT EDITOR WITH LEXICAL": the Script
 * editor's rich-text surface, replacing the hand-rolled per-line `<textarea>`
 * editor with a real Lexical `contentEditable` document - one editable
 * surface with normal mouse text selection, partial-word/partial-sentence
 * formatting, and native Ctrl+Z/Y undo, none of which the previous
 * architecture could provide (see the prior audit's root-cause analysis).
 *
 * Keeps the exact same `{initialDoc, onChange}` contract the old
 * `RichTextEditor` had, so `LessonScriptPanel.tsx`'s `ScriptEditForm` needed
 * no changes beyond the import/tag swap: this component still only ever
 * hands the parent a `RichTextDoc` (never Lexical JSON/HTML/Markdown) via
 * `onChange`, and seeds itself once from `initialDoc` on mount - the parent
 * remounts this component fresh (keyed on `script.id`) each time "Edit
 * script" is opened, exactly like the editor it replaces.
 */
export interface LexicalScriptEditorProps {
  initialDoc: RichTextDoc;
  onChange: (doc: RichTextDoc) => void;
  /**
   * Test-only escape hatch: exposes the underlying `LexicalEditor` instance
   * so tests can drive REAL selection and commands through Lexical's own
   * API - e.g. selecting a specific word and dispatching `FORMAT_TEXT_COMMAND`
   * - rather than simulating a mouse drag in jsdom, which Lexical's own
   * selection model does not reliably support there. Never read by
   * production code (`LessonScriptPanel.tsx` never passes it).
   */
  editorRef?: Ref<LexicalEditor>;
  /**
   * TASK "AI-ASSISTED SCRIPT EDITING": pass-through to Toolbar's own
   * identically-named props (see Toolbar.tsx's doc comments) - this
   * component has no AI-edit state of its own, it only threads these two
   * props down to the one place (Toolbar) that needs Lexical context to act
   * on them. Omitted by `LessonScriptPanel.tsx`'s historical/read-only
   * rendering paths (which never mount this component at all), and by every
   * existing test in this file, so neither changes behavior for any
   * existing caller.
   */
  aiEditEnabled?: boolean;
  onAiEditRequested?: (payload: AiEditRequestPayload) => void;
}

function onLexicalError(error: Error): void {
  // eslint-disable-next-line no-console
  console.error("Lexical script editor error:", error);
}

/** Seeds the editor from `initialDoc` exactly once, on mount - run as an
 * effect rather than via `initialConfig.editorState` because that option's
 * "run only if the root is still empty" semantics are ambiguous once a
 * default empty paragraph has already been created; passing
 * `editorState: null` (skipping default initialization entirely, the same
 * mechanism the collaboration plugin uses to let an external owner populate
 * the root) and importing explicitly here is unambiguous. */
function InitialDocPlugin({ initialDoc }: { initialDoc: RichTextDoc }) {
  const [editor] = useLexicalComposerContext();
  useEffect(() => {
    editor.update(() => $importRichTextDoc(initialDoc), { discrete: true });
    // Intentionally empty deps: seed once on mount only. `initialDoc` is
    // itself computed once per mount by the caller (see LessonScriptPanel's
    // `initialRichDoc` useMemo keyed on `script.id`), so this never needs to
    // re-run for the lifetime of one editor instance.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return null;
}

export function LexicalScriptEditor({
  initialDoc,
  onChange,
  editorRef,
  aiEditEnabled,
  onAiEditRequested,
}: LexicalScriptEditorProps) {
  const initialConfig: InitialConfigType = useMemo(
    () => ({
      namespace: "lesson-script-editor",
      nodes: SCRIPT_EDITOR_NODES,
      onError: onLexicalError,
      // Skip default initialization (which would otherwise seed one empty
      // ParagraphNode) - InitialDocPlugin populates the root explicitly from
      // `initialDoc` instead.
      editorState: null,
    }),
    [],
  );

  return (
    <LexicalComposer initialConfig={initialConfig}>
      {/* TASK "POLISH LEXICAL EDITOR TOOLBAR/TYPOGRAPHY": this wrapper is NOT
          a scroll container (no `overflow`/explicit height here, and none
          exists anywhere else in this app's layout - the window/document
          itself is the only actual scrolling element on this page, both
          before and during Edit mode). That is exactly why `Toolbar`'s own
          `sticky top-16` (just below the 64px sticky application header, UX-3B.3) works correctly: `position: sticky` resolves
          against the NEAREST ANCESTOR WITH A SCROLLING MECHANISM, which for
          this component is the browser viewport itself, so the toolbar
          stays pinned to the top of the viewport (not of some inner box)
          while a long script scrolls beneath it. Deliberately no
          `overflow-hidden` here either, even though it would make the
          toolbar's square top corners clip neatly to this div's rounded
          ones - `overflow: hidden` on an ancestor also makes IT the
          nearest "scrolling ancestor" for sticky purposes (per the CSS
          spec, any `overflow` value other than `visible` counts, even a
          non-scrollable `hidden` box), which would wrongly pin the toolbar
          inside this short, content-sized div instead of the real page
          scroll. The toolbar's own `rounded-t-md` is relied on instead to
          visually match this div's `rounded-md` without clipping. */}
      <div className="flex flex-col rounded-md border border-border">
        <Toolbar aiEditEnabled={aiEditEnabled} onAiEditRequested={onAiEditRequested} />
        <RichTextPlugin
          contentEditable={
            <ContentEditable
              aria-label="Script content"
              className={cn(
                "min-h-32 px-3 py-2 text-sm leading-relaxed text-foreground outline-none",
                // Block spacing, aiming for the same visual rhythm as
                // read-mode's `ScriptBody` (which separates sibling blocks
                // with a `gap-3` flex container): paragraphs/lists get a
                // matching bottom margin, with the very first block never
                // carrying a stray top margin. Headings keep their existing
                // size (`text-base font-semibold` - unchanged, per "do not
                // make headings excessively large") but get a small top
                // margin to separate them from whatever precedes them and a
                // SMALLER bottom margin than a plain paragraph's, so a
                // heading reads as a title that's close to (but still
                // visibly separated from) its own following paragraph,
                // rather than evenly spaced from everything around it.
                "[&>*:first-child]:mt-0",
                "[&_h2]:mt-4 [&_h2]:mb-1.5 [&_h2]:text-base [&_h2]:font-semibold",
                "[&_p]:mb-3 [&_p:last-child]:mb-0",
                "[&_ul]:mb-3 [&_ul:last-child]:mb-0 [&_ul]:list-disc [&_ul]:pl-5",
                "[&_ol]:mb-3 [&_ol:last-child]:mb-0 [&_ol]:list-decimal [&_ol]:pl-5",
                "[&_li]:mb-1 [&_li:last-child]:mb-0",
              )}
            />
          }
          placeholder={null}
          ErrorBoundary={LexicalErrorBoundary}
        />
        <HistoryPlugin />
        <ListPlugin />
        <InitialDocPlugin initialDoc={initialDoc} />
        <OnChangePlugin
          onChange={(_editorState, editor) => onChange(editor.read($exportRichTextDoc))}
          ignoreSelectionChange
        />
        {editorRef && <EditorRefPlugin editorRef={editorRef} />}
      </div>
    </LexicalComposer>
  );
}
