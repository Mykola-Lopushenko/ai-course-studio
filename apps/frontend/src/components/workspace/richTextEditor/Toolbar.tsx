import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type FocusEvent as ReactFocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import {
  $createParagraphNode,
  $getRoot,
  $getSelection,
  $isRangeSelection,
  COMMAND_PRIORITY_LOW,
  FORMAT_TEXT_COMMAND,
  SELECTION_CHANGE_COMMAND,
} from "lexical";
import { $setBlocksType } from "@lexical/selection";
import { $createHeadingNode, $isHeadingNode } from "@lexical/rich-text";
import {
  $isListNode,
  INSERT_ORDERED_LIST_COMMAND,
  INSERT_UNORDERED_LIST_COMMAND,
  REMOVE_LIST_COMMAND,
} from "@lexical/list";
import { mergeRegister } from "@lexical/utils";
import type { RichTextSelectionRange } from "@ai-course-builder/shared";
import type { ScriptEditCommand } from "@ai-course-builder/shared";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import {
  IconBold,
  IconChevronDown,
  IconCompress,
  IconEdit,
  IconHeading,
  IconHornet,
  IconItalic,
  IconLayers,
  IconListBulleted,
  IconListNumbered,
  IconPlus,
  IconSparkles,
} from "@/components/icons";
import { $exportRichTextDoc, $getCanonicalSelectionRange } from "./adapter";

/**
 * TASK "REPLACE CUSTOM TEXTAREA RICH-TEXT EDITOR WITH LEXICAL": the exact
 * five-control toolbar, now driven by the REAL Lexical selection rather than
 * a hand-tracked "active line" - this is the toolbar half of the fix for
 * "Bold formats the entire block instead of only the selected text."
 *
 * Bold/Italic dispatch `FORMAT_TEXT_COMMAND`, which Lexical's own selection
 * model applies directly to the current `RangeSelection` - splitting text
 * nodes at the selection boundaries as needed. With a collapsed cursor and
 * no selection, Lexical's documented default behavior takes over: the
 * command sets the format that will be inherited by the NEXT typed
 * characters, never retroactively reformatting existing text. No custom
 * code is needed for either behavior - it is what dispatching this command
 * against a real `RangeSelection` already does.
 *
 * Heading/Bulleted-list/Numbered-list are block-level transformations,
 * scoped to whichever block(s) the current selection touches:
 * `$setBlocksType` (heading, from `@lexical/selection`) and
 * `INSERT_UNORDERED_LIST_COMMAND`/`INSERT_ORDERED_LIST_COMMAND`/
 * `REMOVE_LIST_COMMAND` (lists, handled by `ListPlugin`'s own
 * `registerList`) both already operate this way out of the box.
 */
type BlockKind = "paragraph" | "heading" | "bulletedList" | "numberedList";

interface ToolbarState {
  bold: boolean;
  italic: boolean;
  block: BlockKind;
  // TASK "AI-ASSISTED SCRIPT EDITING" / "EXTEND AI EDIT TO CONTINUOUS
  // MULTI-BLOCK SELECTIONS": the current selection, translated to canonical
  // RichTextDoc coordinates via `$getCanonicalSelectionRange` (adapter.ts) -
  // `null` for anything the AI Edit control cannot act on (no selection,
  // collapsed, or touching an unsupported block type such as a list - a
  // selection continuously spanning multiple paragraph/heading blocks is
  // supported and yields a non-null selection here). This is the ONLY thing
  // the AI Edit button's enabled/disabled state is driven by; no separate
  // "is AI edit possible" computation exists anywhere else.
  aiEditSelection: RichTextSelectionRange | null;
}

const DEFAULT_STATE: ToolbarState = { bold: false, italic: false, block: "paragraph", aiEditSelection: null };

/**
 * TASK "FIX LIST TOGGLE-OFF BUG": `getTopLevelElementOrThrow()` returns the
 * nearest ancestor-or-self that is a DIRECT CHILD OF THE ROOT (per Lexical's
 * own `LexicalNode.getTopLevelElement` - confirmed by reading its installed
 * 0.52.0 implementation). For a selection inside a list, that direct root
 * child is the `ListNode` itself, NOT the `ListItemNode` nested inside it -
 * `ListItemNode` is never a root child, so `$isListItemNode(topLevel)`
 * below was ALWAYS false and `block` could never become "bulletedList"/
 * "numberedList". That silently broke two things at once: the active state
 * (list buttons never showed `aria-pressed="true"`) and `toggleList`'s own
 * `state.block === kind` check in the component below (always false, so it
 * always re-dispatched `INSERT_*_LIST_COMMAND` - a no-op when already that
 * list type - instead of ever reaching `REMOVE_LIST_COMMAND`, which is
 * exactly the reported "clicking the active list button again does not
 * return to a paragraph" symptom). The fix: check whether `topLevel` IS a
 * `ListNode` directly (that's what it actually is), and read the list type
 * off it with `ListNode.getListType()` - no need to look at its children at
 * all.
 */
function $readToolbarState(): ToolbarState {
  const selection = $getSelection();
  if (!$isRangeSelection(selection)) return DEFAULT_STATE;

  const anchorNode = selection.anchor.getNode();
  const topLevel = anchorNode.getKey() === "root" ? null : anchorNode.getTopLevelElementOrThrow();

  let block: BlockKind = "paragraph";
  if (topLevel && $isHeadingNode(topLevel)) {
    block = "heading";
  } else if (topLevel && $isListNode(topLevel)) {
    block = topLevel.getListType() === "number" ? "numberedList" : "bulletedList";
  }

  const canonical = $getCanonicalSelectionRange();
  const aiEditSelection = canonical.kind === "valid" ? canonical.selection : null;

  return { bold: selection.hasFormat("bold"), italic: selection.hasFormat("italic"), block, aiEditSelection };
}

/**
 * TASK "AI-ASSISTED SCRIPT EDITING": the one-time payload the AI Edit
 * control hands up once the user has picked an action - everything the
 * caller (ScriptEditForm, via LexicalScriptEditor) needs to request a
 * quote/job for the "script_edit" stage. `workingDoc` is exported HERE, at
 * the moment the action is chosen - the current, possibly-unsaved document -
 * never a separately-tracked "last saved" copy, per the explicit
 * requirement that AI editing operates on the live working draft without
 * requiring a save first.
 */
export interface AiEditRequestPayload {
  selection: RichTextSelectionRange;
  workingDoc: ReturnType<typeof $exportRichTextDoc>;
  command: ScriptEditCommand;
  instructions?: string;
}

/**
 * TASK "AI-ASSISTED SCRIPT EDITING - VISUAL REFRESH": each predefined action
 * now also carries a short secondary `description` and its own small
 * `icon`, so the dropdown's action list is immediately scannable (title +
 * one line of what it does) rather than a bare list of labels - a visual
 * change only, the `command` each one dispatches is unchanged.
 */
const PREDEFINED_AI_EDIT_ACTIONS: {
  command: Exclude<ScriptEditCommand, "custom">;
  label: string;
  description: string;
  icon: typeof IconSparkles;
}[] = [
  { command: "make_simpler", label: "Make simpler", description: "Use clearer, simpler language", icon: IconSparkles },
  {
    command: "make_more_detailed",
    label: "Make more detailed",
    description: "Add more depth and explanation",
    icon: IconLayers,
  },
  { command: "add_example", label: "Add example", description: "Include a relevant example", icon: IconPlus },
  { command: "shorten", label: "Shorten", description: "Make it more concise", icon: IconCompress },
];

export interface ToolbarProps {
  /**
   * TASK "AI-ASSISTED SCRIPT EDITING": renders the AI Edit control only when
   * true. Omitted/false by default so every mount that doesn't explicitly
   * opt in - including every existing test in this codebase, and any future
   * read-only/historical rendering of this toolbar - renders the exact same
   * five formatting controls as before this task, with no AI Edit control
   * at all. `LessonScriptPanel.tsx`'s `ScriptEditForm` (the only editable
   * Script surface) is the only caller that ever passes `true`.
   */
  aiEditEnabled?: boolean;
  /**
   * Fired once the user picks a predefined action or submits a custom
   * instruction, with the exact selection/workingDoc/command/instructions
   * to request a quote for. Never fired while the control is disabled.
   */
  onAiEditRequested?: (payload: AiEditRequestPayload) => void;
}

/**
 * UX-1C.3D.1: the plain text of every top-level block, in order. A canonical
 * selection (`{ blockIndex, offset }`, see `$getCanonicalSelectionRange`) is
 * only meaningful for the exact block texts it was captured against: a text
 * edit shifts offsets and inserting/removing a block shifts block indexes.
 * Formatting-only changes (bold/italic, heading <-> paragraph) leave this list
 * - and therefore every canonical coordinate - unchanged.
 */
function $topLevelBlockTexts(): string[] {
  return $getRoot()
    .getChildren()
    .map((child) => child.getTextContent());
}

function sameBlockTexts(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((text, index) => text === b[index]);
}

export function Toolbar({ aiEditEnabled = false, onAiEditRequested }: ToolbarProps = {}) {
  const [editor] = useLexicalComposerContext();
  const [state, setState] = useState<ToolbarState>(DEFAULT_STATE);
  const [aiMenuOpen, setAiMenuOpen] = useState(false);
  const [customInstructions, setCustomInstructions] = useState("");
  const aiMenuRef = useRef<HTMLDivElement>(null);
  const aiTriggerRef = useRef<HTMLButtonElement>(null);
  const aiMenuListRef = useRef<HTMLDivElement>(null);
  const aiMenuId = useId();
  // UX-1C.3: the selection the AI Edit menu was OPENED with. While the menu is
  // open it is the only selection an action can apply to, so moving focus into
  // the popup (which may change the DOM selection Lexical reads) can neither
  // disable the control nor redirect an edit to a different range.
  const [openedSelection, setOpenedSelection] = useState<RichTextSelectionRange | null>(null);
  const [activeAiItem, setActiveAiItem] = useState(0);
  // Where to put focus once the menu has rendered (keyboard opening only).
  const pendingAiMenuFocusRef = useRef<"first" | "last" | null>(null);
  // UX-1C.3D.1: the block texts the opened selection was captured against
  // (null while the menu is closed). Used to reject stale coordinates.
  const openedBlockTextsRef = useRef<string[] | null>(null);

  useEffect(() => {
    // Both listeners keep the toolbar's active state following the CURRENT
    // selection: `registerUpdateListener` catches content edits (e.g.
    // typing past a formatting boundary), `SELECTION_CHANGE_COMMAND` catches
    // a selection/cursor move with no content change (e.g. clicking into a
    // different line).
    return mergeRegister(
      editor.registerUpdateListener(() => {
        setState(editor.read($readToolbarState));
      }),
      editor.registerCommand(
        SELECTION_CHANGE_COMMAND,
        () => {
          setState(editor.read($readToolbarState));
          return false;
        },
        COMMAND_PRIORITY_LOW,
      ),
    );
  }, [editor]);

  const toggleHeading = useCallback(() => {
    const isHeading = state.block === "heading";
    editor.update(() => {
      const selection = $getSelection();
      if (!$isRangeSelection(selection)) return;
      $setBlocksType(selection, () => (isHeading ? $createParagraphNode() : $createHeadingNode("h2")));
    });
  }, [editor, state.block]);

  const toggleList = useCallback(
    (kind: "bulletedList" | "numberedList") => {
      if (state.block === kind) {
        editor.dispatchCommand(REMOVE_LIST_COMMAND, undefined);
      } else {
        editor.dispatchCommand(
          kind === "bulletedList" ? INSERT_UNORDERED_LIST_COMMAND : INSERT_ORDERED_LIST_COMMAND,
          undefined,
        );
      }
    },
    [editor, state.block],
  );

  // TASK "AI-ASSISTED SCRIPT EDITING": close the (non-floating, anchored)
  // action-picker dropdown on an outside click or Escape (small anchored menu,
  // not a modal - see this control's own doc comment below).
  //
  // UX-1C.3: `closeAiMenu(true)` also returns focus to the trigger when focus
  // was inside the control. Escape is consumed (`preventDefault`) so a dialog's
  // own Escape handler (which skips already-handled events) does not also act.
  const closeAiMenu = useCallback((restoreFocusToTrigger: boolean) => {
    setAiMenuOpen(false);
    setOpenedSelection(null);
    openedBlockTextsRef.current = null;
    if (restoreFocusToTrigger) aiTriggerRef.current?.focus();
  }, []);

  useEffect(() => {
    if (!aiMenuOpen) return;
    function handlePointerDown(event: MouseEvent) {
      if (aiMenuRef.current && !aiMenuRef.current.contains(event.target as Node)) {
        closeAiMenu(false);
      }
    }
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      // UX-1C.3D.1: a popup inside an inert ancestor belongs to a page that a
      // modal dialog has isolated (it can stay open because a browser blurs an
      // element that becomes inert with a null relatedTarget, which the region
      // blur handler deliberately ignores - browser behaviour, not verified in
      // jsdom). That Escape is meant for the modal: close the stale popup, but do not
      // consume the event and do not move focus back into the inert page. The
      // dialog's own window-level handler (which runs after this document-level
      // one) then receives it. `aiMenuRef` is the wrapper around the trigger
      // and popup, so `closest` covers the popup and every ancestor of it.
      if (aiMenuRef.current?.closest("[inert]")) {
        closeAiMenu(false);
        return;
      }
      event.preventDefault();
      // Only move focus when it is inside the control; a menu opened with the
      // mouse leaves focus in the editor and must keep it there.
      closeAiMenu(Boolean(aiMenuRef.current?.contains(document.activeElement)));
    }
    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [aiMenuOpen, closeAiMenu]);

  // UX-1C.3D.1: close the menu when the document's CONTENT changes under it.
  // The opened selection holds block/offset coordinates; a programmatic text or
  // block change while focus sits in the popup would leave them pointing at
  // the wrong text, and the effect below deliberately ignores changes while
  // focus is inside the control. Dirty-node metadata is only a cheap pre-filter
  // (selection-only updates dirty nothing, so they never reach the comparison):
  // formatting-only updates dirty nodes too, so the decision is made by
  // comparing the block texts with the ones captured when the menu opened.
  // Focus is not restored; the menu simply closes and a new opening captures a
  // fresh selection.
  useEffect(
    () =>
      editor.registerUpdateListener(({ editorState, dirtyElements, dirtyLeaves }) => {
        const opened = openedBlockTextsRef.current;
        if (!opened) return;
        if (dirtyElements.size === 0 && dirtyLeaves.size === 0) return;
        if (!sameBlockTexts(opened, editorState.read($topLevelBlockTexts))) closeAiMenu(false);
      }),
    [editor, closeAiMenu],
  );

  // Reset the custom-instruction draft and menu cursor whenever the menu
  // closes, so reopening it (for a fresh selection) never shows stale text.
  useEffect(() => {
    if (!aiMenuOpen) {
      setCustomInstructions("");
      setActiveAiItem(0);
    }
  }, [aiMenuOpen]);

  const getAiMenuItems = useCallback(
    () => Array.from(aiMenuListRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? []),
    [],
  );

  // Keyboard opening: move focus onto the first (or last) action once rendered.
  useEffect(() => {
    if (!aiMenuOpen) return;
    const target = pendingAiMenuFocusRef.current;
    pendingAiMenuFocusRef.current = null;
    if (!target) return;
    const items = getAiMenuItems();
    const index = target === "last" ? items.length - 1 : 0;
    setActiveAiItem(Math.max(index, 0));
    items[index]?.focus();
  }, [aiMenuOpen, getAiMenuItems]);

  // If the user changes the editor selection while the menu is open and focus
  // is NOT inside the control (e.g. extending it with the keyboard after a
  // mouse open), the menu closes instead of silently acting on a stale range.
  useEffect(() => {
    if (!aiMenuOpen) return;
    if (aiMenuRef.current?.contains(document.activeElement)) return;
    if (JSON.stringify(state.aiEditSelection) !== JSON.stringify(openedSelection)) closeAiMenu(false);
  }, [aiMenuOpen, state.aiEditSelection, openedSelection, closeAiMenu]);

  // While the menu is open the selection captured at open time is authoritative.
  const aiEditSelection = aiMenuOpen && openedSelection ? openedSelection : state.aiEditSelection;
  const aiEditDisabled = !aiEditEnabled || aiEditSelection == null;

  const openAiMenu = useCallback(
    (focus: "first" | "last" | null) => {
      if (!state.aiEditSelection) return;
      pendingAiMenuFocusRef.current = focus;
      openedBlockTextsRef.current = editor.read($topLevelBlockTexts);
      setOpenedSelection(state.aiEditSelection);
      setAiMenuOpen(true);
    },
    [editor, state.aiEditSelection],
  );

  const dispatchAiEditRequest = useCallback(
    (command: ScriptEditCommand, instructions?: string) => {
      if (!aiEditSelection) return;
      // UX-1C.3D.1: never send coordinates captured against a different
      // document. The update listener normally closes the menu first (and
      // clears the snapshot, which is why a missing snapshot while this
      // closure still sees the menu as open also means "invalidated"); this
      // covers an action activated before React has flushed that close.
      if (aiMenuOpen) {
        const openedTexts = openedBlockTextsRef.current;
        if (!openedTexts || !sameBlockTexts(openedTexts, editor.read($topLevelBlockTexts))) {
          closeAiMenu(false);
          return;
        }
      }
      const workingDoc = editor.read($exportRichTextDoc);
      const focusWasInsidePopup = Boolean(aiMenuRef.current?.contains(document.activeElement));
      closeAiMenu(false);
      onAiEditRequested?.({ selection: aiEditSelection, workingDoc, command, instructions });
      // Keep keyboard users anchored: only if the caller did not already move
      // focus (e.g. back into the editor), return it to the trigger rather
      // than letting it fall to <body> when the popup unmounts.
      if (focusWasInsidePopup && aiMenuRef.current?.contains(document.activeElement)) {
        aiTriggerRef.current?.focus();
      }
    },
    [aiEditSelection, aiMenuOpen, closeAiMenu, editor, onAiEditRequested],
  );

  // role="menu" keyboard model (predefined actions only; the custom field is
  // outside the menu element and never reaches this handler).
  function handleAiMenuKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const items = getAiMenuItems();
    if (items.length === 0) return;
    const current = items.indexOf(document.activeElement as HTMLButtonElement);
    let next: number;
    switch (event.key) {
      case "ArrowDown":
        next = current < 0 ? 0 : (current + 1) % items.length;
        break;
      case "ArrowUp":
        next = current <= 0 ? items.length - 1 : current - 1;
        break;
      case "Home":
        next = 0;
        break;
      case "End":
        next = items.length - 1;
        break;
      default:
        return;
    }
    event.preventDefault();
    setActiveAiItem(next);
    items[next]?.focus();
  }

  // Leaving the whole control (trigger + popup) with Tab / Shift+Tab or by
  // focusing something else closes the menu. A null relatedTarget (click on a
  // non-focusable part of the popup, window blur) is deliberately ignored.
  function handleAiRegionBlur(event: ReactFocusEvent<HTMLDivElement>) {
    if (!aiMenuOpen) return;
    const next = event.relatedTarget as Node | null;
    if (next && !event.currentTarget.contains(next)) closeAiMenu(false);
  }

  /**
   * TASK "POLISH LEXICAL EDITOR TOOLBAR/TYPOGRAPHY": shared classes so the
   * five controls are visually identical except for their pressed state -
   * compact equal-size squares (not `size="sm"`'s default text-button
   * padding), subtle rounded corners, a muted hover, and a clearly visible
   * active/selected fill, closer to a lightweight Notion/Google Docs
   * formatting bar than a Word ribbon. `Button`'s own `ghost` variant
   * already supplies the app-consistent `focus-visible:ring-2
   * focus-visible:ring-primary` keyboard-focus state and transition - this
   * only overrides size/shape/active-fill, nothing focus-related.
   */
  // TASK "POLISH TOOLBAR CONTRAST": each icon below also gets an explicit
  // `strokeWidth={2.25}` prop - a per-instance override of `icons.tsx`'s
  // shared 1.75 default, scoped to only these five toolbar icons at their
  // existing h-4 w-4 (16px) size inside the existing 32x32 (`h-8 w-8`)
  // button, legible without reading as bold/heavy. Every OTHER icon in the
  // app keeps its original 1.75 stroke - `icons.tsx` itself is unchanged.
  function controlClassName(pressed: boolean): string {
    // Inactive controls use `text-foreground` (not `text-muted-foreground`,
    // which read as near-disabled against the sticky bar's opaque
    // background) - only the hover/active FILL stays on `bg-muted`,
    // unchanged from before.
    return cn(
      "flex h-8 w-8 items-center justify-center rounded-md p-0 text-foreground transition-colors",
      pressed ? "bg-muted" : "hover:bg-muted",
    );
  }

  return (
    <div
      role="toolbar"
      aria-label="Formatting"
      // Sticky within the editor's own surface (not a page-fixed bar - see
      // LexicalScriptEditor.tsx's wrapper comment for why `top-0` here is
      // correct for this app's actual scroll container): an opaque
      // `bg-background` (matching the Card it sits in, not the previous
      // translucent `bg-muted/20`) so scrolling text never shows through,
      // `z-10` so the editor's own text never visually overlaps it, and
      // `rounded-t-md` to match the wrapping surface's own corner radius.
      className="sticky top-16 z-10 flex items-center gap-1 rounded-t-md border-b border-border bg-background px-1.5 py-1"
    >
      <Button
        type="button"
        variant="ghost"
        aria-label="Bold"
        title="Bold"
        aria-pressed={state.bold}
        className={controlClassName(state.bold)}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => editor.dispatchCommand(FORMAT_TEXT_COMMAND, "bold")}
      >
        <IconBold className="h-4 w-4" strokeWidth={2.25} />
      </Button>
      <Button
        type="button"
        variant="ghost"
        aria-label="Italic"
        title="Italic"
        aria-pressed={state.italic}
        className={controlClassName(state.italic)}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => editor.dispatchCommand(FORMAT_TEXT_COMMAND, "italic")}
      >
        <IconItalic className="h-4 w-4" strokeWidth={2.25} />
      </Button>
      <span aria-hidden="true" className="mx-0.5 h-5 w-px bg-border" />
      <Button
        type="button"
        variant="ghost"
        aria-label="Heading"
        title="Heading"
        aria-pressed={state.block === "heading"}
        className={controlClassName(state.block === "heading")}
        onMouseDown={(e) => e.preventDefault()}
        onClick={toggleHeading}
      >
        <IconHeading className="h-4 w-4" strokeWidth={2.25} />
      </Button>
      <span aria-hidden="true" className="mx-0.5 h-5 w-px bg-border" />
      <Button
        type="button"
        variant="ghost"
        aria-label="Bulleted list"
        title="Bulleted list"
        aria-pressed={state.block === "bulletedList"}
        className={controlClassName(state.block === "bulletedList")}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => toggleList("bulletedList")}
      >
        <IconListBulleted className="h-4 w-4" strokeWidth={2.25} />
      </Button>
      <Button
        type="button"
        variant="ghost"
        aria-label="Numbered list"
        title="Numbered list"
        aria-pressed={state.block === "numberedList"}
        className={controlClassName(state.block === "numberedList")}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => toggleList("numberedList")}
      >
        <IconListNumbered className="h-4 w-4" strokeWidth={2.25} />
      </Button>
      {/* TASK "AI-ASSISTED SCRIPT EDITING": rendered ONLY when `aiEditEnabled`
          is explicitly passed (ScriptEditForm's editable surface) - never in
          any historical/read-only view, since none of those mount this
          toolbar with that prop at all (see LessonScriptPanel.tsx's
          ScriptBody/ScriptVersionPreview, which render plain static markup,
          never <LexicalScriptEditor>). A small, anchored, non-floating
          dropdown (`absolute` positioned against THIS button's own `relative`
          wrapper, not tracking the text selection's screen coordinates) -
          deliberately not the app's full-screen `Dialog`, which would be a
          heavier UX than "choose one of five short actions" needs, and not
          a floating toolbar that follows the selection, which the task
          explicitly rules out. */}
      {aiEditEnabled && (
        <>
          <span aria-hidden="true" className="mx-0.5 h-5 w-px bg-border" />
          {/* TASK "AI-ASSISTED SCRIPT EDITING - VISUAL REFRESH" / UX-1C.3 Tangerine:
              the AI Edit control keeps its own identity - a dark `ai-ink` pill
              with Tangerine text, icon and outline when closed (the same in
              Dark and Light), a solid Tangerine fill with ink text when open.
              Closed hover keeps the ink fill and only brightens the accent and
              adds a static, hover-only glow (no animation beyond a short
              colour/shadow transition). Pressed uses the darker `ai-active`.
              Disabled is flat and has no glow. Props, callbacks and the
              disabled condition are the same as before this pass. */}
          <div ref={aiMenuRef} className="relative" onBlur={handleAiRegionBlur}>
            <Button
              ref={aiTriggerRef}
              type="button"
              variant="ghost"
              aria-label="AI Edit"
              title={
                aiEditDisabled
                  ? "Select text within or across paragraphs/headings to use AI Edit"
                  : "AI Edit"
              }
              aria-haspopup="menu"
              aria-expanded={aiMenuOpen}
              aria-controls={aiMenuOpen && !aiEditDisabled ? aiMenuId : undefined}
              disabled={aiEditDisabled}
              className={cn(
                "flex h-8 items-center gap-1.5 rounded-md border px-2.5 text-sm font-semibold transition-[color,background-color,border-color,box-shadow] duration-fast ease-standard",
                aiEditDisabled
                  ? "border-border bg-transparent text-muted-foreground"
                  : aiMenuOpen
                    ? "border-ai bg-ai text-ai-foreground hover:bg-ai-hover active:bg-ai-active [[data-theme=light]_&]:border-ai-ink"
                    : "border-ai bg-ai-ink text-ai hover:border-ai-hover hover:bg-ai-ink hover:text-ai-hover hover:shadow-[0_0_12px_hsl(var(--ai)/0.35)] active:border-ai-active active:bg-ai-ink active:text-ai-active active:shadow-none",
              )}
              onMouseDown={(e) => e.preventDefault()}
              onClick={(event) => {
                if (aiMenuOpen) {
                  closeAiMenu(false);
                } else {
                  // detail === 0 is a keyboard (Enter / Space) or assistive-
                  // technology activation: move focus into the menu. A real
                  // mouse click (detail >= 1) leaves focus where it is.
                  openAiMenu(event.detail === 0 ? "first" : null);
                }
              }}
              onKeyDown={(event) => {
                if (aiEditDisabled || (event.key !== "ArrowDown" && event.key !== "ArrowUp")) return;
                event.preventDefault();
                const target = event.key === "ArrowUp" ? "last" : "first";
                if (!aiMenuOpen) {
                  openAiMenu(target);
                } else {
                  const items = getAiMenuItems();
                  const item = target === "last" ? items[items.length - 1] : items[0];
                  setActiveAiItem(target === "last" ? items.length - 1 : 0);
                  item?.focus();
                }
              }}
            >
              <IconHornet className="h-4 w-4 shrink-0" strokeWidth={2} />
              AI Edit
              <IconChevronDown
                className={cn("h-3.5 w-3.5 shrink-0 transition-transform duration-fast", aiMenuOpen && "rotate-180")}
                strokeWidth={2.25}
              />
            </Button>
            {aiMenuOpen && !aiEditDisabled && (
              // The popup is one dark surface in both themes. Only the
              // predefined actions live in the semantic `role="menu"`; the
              // custom-instruction field and Go button sit beside it inside
              // the same visual popup (a menu may only contain menu items).
              <div className="absolute left-0 top-full z-20 mt-1.5 w-72 rounded-lg border border-ai/70 bg-ai-ink p-1.5 shadow-xl">
                <div
                  ref={aiMenuListRef}
                  id={aiMenuId}
                  role="menu"
                  aria-label="AI Edit actions"
                  aria-orientation="vertical"
                  onKeyDown={handleAiMenuKeyDown}
                >
                  {PREDEFINED_AI_EDIT_ACTIONS.map((action, index) => {
                    const ActionIcon = action.icon;
                    return (
                      <button
                        key={action.command}
                        type="button"
                        role="menuitem"
                        tabIndex={index === activeAiItem ? 0 : -1}
                        // TASK "...VISUAL REFRESH": an explicit `aria-label`
                        // pins this menuitem's accessible name to exactly the
                        // action's own label even though the visible button
                        // also contains a secondary description, so every
                        // existing query by accessible name keeps matching.
                        aria-label={action.label}
                        className="flex w-full items-start gap-2.5 rounded-md px-2.5 py-2 text-left transition-colors duration-fast hover:bg-white/5 focus-visible:bg-white/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ai"
                        onFocus={() => setActiveAiItem(index)}
                        onClick={() => dispatchAiEditRequest(action.command)}
                      >
                        <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-ai/15 text-ai">
                          <ActionIcon className="h-4 w-4" strokeWidth={2} />
                        </span>
                        <span className="flex flex-col gap-0.5">
                          <span className="text-sm font-semibold text-ai-ink-foreground">{action.label}</span>
                          <span className="text-xs text-ai-ink-foreground/60">{action.description}</span>
                        </span>
                      </button>
                    );
                  })}
                </div>
                <div aria-hidden="true" className="my-1.5 h-px bg-ai/20" />
                <div className="flex items-start gap-2.5 px-2.5 py-2">
                  <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-ai/15 text-ai">
                    <IconEdit className="h-4 w-4" strokeWidth={2} />
                  </span>
                  <div className="flex flex-1 flex-col gap-1">
                    <label htmlFor="ai-edit-custom-instructions" className="text-sm font-semibold text-ai-ink-foreground">
                      Custom instruction
                    </label>
                    <span className="text-xs text-ai-ink-foreground/60">Tell the AI exactly what to do</span>
                    <div className="mt-1 flex gap-1.5">
                      <input
                        id="ai-edit-custom-instructions"
                        type="text"
                        value={customInstructions}
                        onChange={(e) => setCustomInstructions(e.target.value)}
                        placeholder="e.g. Make this more formal"
                        className="h-7 flex-1 rounded-md border border-ai/60 bg-black/25 px-2 text-xs text-ai-ink-foreground outline-none placeholder:text-ai-ink-foreground/55 focus-visible:border-ai focus-visible:ring-2 focus-visible:ring-ai"
                        onKeyDown={(e) => {
                          if (e.key === "Enter" && customInstructions.trim()) {
                            dispatchAiEditRequest("custom", customInstructions.trim());
                          }
                        }}
                      />
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-7 bg-ai px-2.5 text-xs font-semibold text-ai-foreground transition-colors duration-fast hover:bg-ai-hover active:bg-ai-active"
                        disabled={!customInstructions.trim()}
                        onClick={() => dispatchAiEditRequest("custom", customInstructions.trim())}
                      >
                        Go
                      </Button>
                    </div>
                  </div>
                </div>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}
