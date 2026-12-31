import { afterEach, beforeEach, vi, type MockInstance } from "vitest";

/**
 * jsdom has no layout engine: every getBoundingClientRect() is all zeros. The version selector (BriefVersionSwitcher) measures its trigger before painting and CLOSES the list when the
 * trigger is not inside the viewport below the sticky header (a zero rectangle ends at 0, above that header), which is the intended production behaviour. A test that has to open the list
 * therefore needs a realistic, VISIBLE trigger rectangle.
 *
 * Scope is deliberately narrow: only a button that declares aria-haspopup="listbox" gets the rectangle; every other element keeps jsdom's own answer. The spy is created in beforeEach and
 * restored in afterEach (this spy only: other mocks of the suite are not touched), so nothing leaks between tests. Dedicated placement tests (off-screen trigger, flip, scroll
 * repositioning) do not use this helper; they supply their own rectangles.
 */
export const VISIBLE_TRIGGER_RECT = { top: 200, bottom: 244, left: 40, right: 220, width: 180, height: 44, x: 40, y: 200 } as const;

export function installVisibleListboxTriggerGeometry(): void {
  let spy: MockInstance | null = null;
  beforeEach(() => {
    const original = HTMLButtonElement.prototype.getBoundingClientRect;
    spy = vi.spyOn(HTMLButtonElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLButtonElement) {
      if (this.getAttribute("aria-haspopup") === "listbox") return { ...VISIBLE_TRIGGER_RECT, toJSON: () => ({}) } as DOMRect;
      return original.call(this);
    });
  });
  afterEach(() => {
    spy?.mockRestore();
    spy = null;
  });
}
