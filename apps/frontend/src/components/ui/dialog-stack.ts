/**
 * Dependency-free modal infrastructure for `Dialog` (UX-1C.3).
 *
 * A module-level stack of open dialogs. Entries are keyed by a stable id, so
 * registering twice (React StrictMode re-runs effects) never duplicates one.
 * Everything that is global - the keydown / focusin listeners, background
 * isolation and the body scroll lock - is derived from the stack in one place
 * (`sync`), so it is installed when the first entry registers and fully
 * removed when the last one is removed.
 *
 * Phases: an entry is `open` (receives keyboard input and focus) or `exiting`
 * (its close animation is still visible). Background isolation and the scroll
 * lock are held until the LAST entry - including an exiting one - is removed,
 * so a fading scrim can never let a click through to the page underneath.
 *
 * Background isolation sets `inert` on every direct child of `<body>` except
 * the topmost open dialog's wrapper. Dialogs portal straight into `<body>`, so
 * `inert` is never applied to an ancestor of the active dialog. Elements that
 * were already `inert` are left alone and never "restored" by us.
 *
 * LIMITATIONS (not a general-purpose modal library):
 * - Focus enforcement and the Tab trap do not see into shadow DOM or iframes.
 * - Nodes appended to `<body>` while a modal is open are not made inert until
 *   the stack next changes.
 * - Other portal libraries rendering outside the dialog (menus, toasts) would
 *   be treated as "outside the modal" by the focus guard.
 * - jsdom does not implement `inert`; tests can only assert the attribute.
 */

export interface DialogEntry {
  id: string;
  phase: "open" | "exiting";
  getWrapper: () => HTMLElement | null;
  getPanel: () => HTMLElement | null;
  /** Escape on the topmost open dialog. The dialog decides whether to dismiss. */
  requestClose: () => void;
  /** Last focused element inside this dialog's panel (for the focus guard). */
  lastFocused: HTMLElement | null;
}

const entries: DialogEntry[] = [];
const inertedByUs = new Set<Element>();
let listenersInstalled = false;
let savedBodyStyle: { overflow: string; paddingRight: string } | null = null;

const SKIPPED_TAGS = new Set(["SCRIPT", "STYLE", "LINK", "TEMPLATE", "NOSCRIPT"]);

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "area[href]",
  "button",
  "input",
  "select",
  "textarea",
  "summary",
  "iframe",
  "audio[controls]",
  "video[controls]",
  '[contenteditable]:not([contenteditable="false"])',
  "[tabindex]",
].join(",");

// ---------------------------------------------------------------------------
// Focusable-element filtering
// ---------------------------------------------------------------------------

function isRendered(element: HTMLElement, stopAt?: HTMLElement): boolean {
  for (let node: HTMLElement | null = element; node; node = node.parentElement) {
    const style = window.getComputedStyle(node);
    if (style.display === "none") return false;
    if (node === element && (style.visibility === "hidden" || style.visibility === "collapse")) return false;
    if (node === stopAt) break;
  }
  return true;
}

function isDisabled(element: HTMLElement): boolean {
  try {
    return element.matches(":disabled");
  } catch {
    return (element as HTMLButtonElement).disabled === true;
  }
}

/** True when `element` can currently receive focus (and, by default, is in the Tab order). */
export function isFocusable(element: HTMLElement, options: { allowNegativeTabIndex?: boolean; root?: HTMLElement } = {}): boolean {
  if (isDisabled(element)) return false;
  if (element instanceof HTMLInputElement && element.type === "hidden") return false;
  const tabIndex = element.getAttribute("tabindex");
  if (!options.allowNegativeTabIndex && tabIndex !== null && Number(tabIndex) < 0) return false;
  if (element.closest("[inert],[hidden]")) return false;
  return isRendered(element, options.root);
}

export function getFocusable(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter((el) =>
    isFocusable(el, { root }),
  );
}

/** Focus order on open: explicit `[data-autofocus]`, else first focusable, else the panel. */
export function focusInitial(panel: HTMLElement): void {
  const explicit = panel.querySelector<HTMLElement>("[data-autofocus]");
  if (explicit && isFocusable(explicit, { allowNegativeTabIndex: true, root: panel })) {
    explicit.focus();
    return;
  }
  const first = getFocusable(panel)[0];
  if (first) {
    first.focus();
    return;
  }
  panel.focus();
}

// ---------------------------------------------------------------------------
// Stack
// ---------------------------------------------------------------------------

export function getTopOpenDialog(): DialogEntry | null {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    if (entries[i]!.phase === "open") return entries[i]!;
  }
  return null;
}

export function isTopOpenDialog(id: string): boolean {
  return getTopOpenDialog()?.id === id;
}

export function isDialogRegistered(id: string): boolean {
  return entries.some((entry) => entry.id === id);
}

/** Number of registered dialogs (open or exiting). Exposed for tests. */
export function getDialogStackDepth(): number {
  return entries.length;
}

export function registerDialog(entry: DialogEntry): void {
  const existing = entries.findIndex((candidate) => candidate.id === entry.id);
  if (existing !== -1) entries.splice(existing, 1);
  entry.phase = "open";
  entries.push(entry);
  sync();
}

export function markDialogExiting(id: string): void {
  const entry = entries.find((candidate) => candidate.id === id);
  if (!entry || entry.phase === "exiting") return;
  entry.phase = "exiting";
  sync();
}

export function unregisterDialog(id: string): void {
  const index = entries.findIndex((candidate) => candidate.id === id);
  if (index === -1) return;
  entries.splice(index, 1);
  sync();
}

// ---------------------------------------------------------------------------
// Global side effects derived from the stack
// ---------------------------------------------------------------------------

function onKeyDown(event: KeyboardEvent): void {
  if (event.defaultPrevented || event.isComposing) return;
  const top = getTopOpenDialog();
  if (!top) return;

  if (event.key === "Escape") {
    // Consumed here so no other Escape handler (e.g. a lower dialog) also acts.
    event.preventDefault();
    top.requestClose();
    return;
  }

  if (event.key !== "Tab") return;
  const panel = top.getPanel();
  if (!panel) return;

  const items = getFocusable(panel);
  const active = document.activeElement;
  if (items.length === 0) {
    event.preventDefault();
    panel.focus();
    return;
  }
  const first = items[0]!;
  const last = items[items.length - 1]!;
  if (!active || !panel.contains(active)) {
    event.preventDefault();
    (event.shiftKey ? last : first).focus();
    return;
  }
  if (event.shiftKey && (active === first || active === panel)) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && active === last) {
    event.preventDefault();
    first.focus();
  }
}

function onFocusIn(event: FocusEvent): void {
  const top = getTopOpenDialog();
  if (!top) return;
  const target = event.target;
  if (!(target instanceof HTMLElement)) return;
  const wrapper = top.getWrapper();
  const panel = top.getPanel();
  if (!wrapper || !panel) return;
  if (panel.contains(target)) {
    top.lastFocused = target;
    return;
  }
  if (wrapper.contains(target)) return; // scrim
  // Focus escaped the topmost modal (programmatic focus, shadow-less outside node...).
  const previous = top.lastFocused;
  if (previous && panel.contains(previous) && isFocusable(previous, { allowNegativeTabIndex: true, root: panel })) {
    previous.focus();
  } else {
    focusInitial(panel);
  }
}

function syncListeners(): void {
  const needed = entries.length > 0;
  if (needed && !listenersInstalled) {
    window.addEventListener("keydown", onKeyDown);
    document.addEventListener("focusin", onFocusIn);
    listenersInstalled = true;
  } else if (!needed && listenersInstalled) {
    window.removeEventListener("keydown", onKeyDown);
    document.removeEventListener("focusin", onFocusIn);
    listenersInstalled = false;
  }
}

function syncIsolation(): void {
  const active = entries.length > 0;
  const topWrapper = getTopOpenDialog()?.getWrapper() ?? null;
  for (const element of Array.from(document.body.children)) {
    if (SKIPPED_TAGS.has(element.tagName)) continue;
    const shouldBeInert = active && element !== topWrapper;
    if (shouldBeInert) {
      if (!element.hasAttribute("inert")) {
        element.setAttribute("inert", "");
        inertedByUs.add(element);
      }
    } else if (inertedByUs.has(element)) {
      element.removeAttribute("inert");
      inertedByUs.delete(element);
    }
  }
  for (const element of Array.from(inertedByUs)) {
    if (!element.isConnected) inertedByUs.delete(element);
  }
}

function syncScrollLock(): void {
  const body = document.body;
  if (entries.length > 0 && !savedBodyStyle) {
    savedBodyStyle = { overflow: body.style.overflow, paddingRight: body.style.paddingRight };
    // Compensate for the vanishing scrollbar so the page does not shift. Only
    // meaningful with real layout (clientWidth is 0 without it, e.g. in jsdom).
    const clientWidth = document.documentElement.clientWidth;
    const scrollbarGap = clientWidth > 0 ? window.innerWidth - clientWidth : 0;
    if (scrollbarGap > 0) {
      const current = Number.parseFloat(window.getComputedStyle(body).paddingRight) || 0;
      body.style.paddingRight = `${current + scrollbarGap}px`;
    }
    body.style.overflow = "hidden";
  } else if (entries.length === 0 && savedBodyStyle) {
    body.style.overflow = savedBodyStyle.overflow;
    body.style.paddingRight = savedBodyStyle.paddingRight;
    savedBodyStyle = null;
  }
}

function sync(): void {
  syncListeners();
  syncIsolation();
  syncScrollLock();
}

// ---------------------------------------------------------------------------
// Focus restoration
// ---------------------------------------------------------------------------

function isUsableTarget(element: HTMLElement): boolean {
  return element.isConnected && isFocusable(element, { allowNegativeTabIndex: true });
}

/** Last-resort target when the opener is gone: the page's main landmark or app root, not just <body>. */
function focusPageFallback(): void {
  const target = document.querySelector<HTMLElement>("main, [role='main']") ?? document.getElementById("root");
  if (!target || target.closest("[inert]")) {
    document.body.focus?.();
    return;
  }
  const hadTabIndex = target.hasAttribute("tabindex");
  const previousOutline = target.style.outline;
  if (!hadTabIndex) target.setAttribute("tabindex", "-1");
  target.style.outline = "none";
  target.addEventListener(
    "blur",
    () => {
      if (!hadTabIndex) target.removeAttribute("tabindex");
      target.style.outline = previousOutline;
    },
    { once: true },
  );
  target.focus({ preventScroll: true });
}

/**
 * Return focus after a dialog closes. Called only once background isolation
 * that would block the target has been released (or when the target lives in
 * a dialog that is now the topmost one).
 */
export function restoreFocus(opener: HTMLElement | null): void {
  const top = getTopOpenDialog();
  const topWrapper = top?.getWrapper() ?? null;
  if (opener && isUsableTarget(opener) && (!topWrapper || topWrapper.contains(opener))) {
    opener.focus();
    if (document.activeElement === opener) return;
  }
  if (top) {
    const panel = top.getPanel();
    if (panel) {
      // Never steal focus that is already inside the topmost dialog.
      if (!panel.contains(document.activeElement)) focusInitial(panel);
      return;
    }
  }
  focusPageFallback();
}
