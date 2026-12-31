import type { Klass, LexicalNode } from "lexical";
import { HeadingNode } from "@lexical/rich-text";
import { ListNode, ListItemNode } from "@lexical/list";

/**
 * TASK "REPLACE CUSTOM TEXTAREA RICH-TEXT EDITOR WITH LEXICAL": the CLOSED
 * set of node types ever registered on the Script editor's Lexical
 * instance. `RootNode`/`ParagraphNode`/`TextNode`/`LineBreakNode` are
 * Lexical's own always-present built-ins (never optional, so they need no
 * explicit registration here). Nothing else - no `QuoteNode`, `CodeNode`,
 * `LinkNode`, horizontal rule, table, etc. - is ever registered, so none of
 * those structures can ever be created through this editor instance, no
 * matter what a plugin, keyboard shortcut, or pasted HTML might otherwise
 * attempt: an unregistered node class cannot be instantiated by Lexical's
 * reconciler/parser/HTML-importer at all (it has nowhere to put the node).
 *
 * This is the structural mechanism - not a curated extension list we have
 * to keep policing - that keeps the toolbar's five commands a true closed
 * surface, per the task's explicit "do not use a broad convenience
 * registration that enables unsupported document structures" requirement.
 */
export const SCRIPT_EDITOR_NODES: ReadonlyArray<Klass<LexicalNode>> = [HeadingNode, ListNode, ListItemNode];
