import { describe, expect, it } from "vitest";
import { computePlacement, type Rect } from "./popupPosition";

/** UX-3C.5CD.R5.FIX5 (F3). PREPARED, NOT RUN by the implementer. The placement rules are pure arithmetic over measurements; real geometry still needs a browser check. */
const vp = { width: 1280, height: 800 };
const trigger = (top: number, left = 100, height = 44, width = 180): Rect => ({ top, bottom: top + height, left, right: left + width });
const base = { viewport: vp, width: 352, desiredHeight: 400, topInset: 64 };

describe("computePlacement", () => {
  it("opens below the trigger, anchored to it, when there is room", () => {
    const p = computePlacement({ ...base, trigger: trigger(120) });
    expect(p).toMatchObject({ placement: "below", left: 100, width: 352, top: 120 + 44 + 8, bottom: null, maxHeight: 400, triggerVisible: true });
  });

  it("flips above when the space below is too small and the space above is larger, hugging the trigger from the viewport bottom", () => {
    const p = computePlacement({ ...base, trigger: trigger(700) });
    expect(p.placement).toBe("above");
    expect(p.top).toBeNull();
    expect(p.bottom).toBe(800 - 700 + 8);
    expect(p.maxHeight).toBe(400); // 700 - 8 above is plenty
  });

  it("never extends below the viewport or under the sticky header: the list is shortened and scrolls inside", () => {
    const below = computePlacement({ ...base, trigger: trigger(500) }); // 800 - 544 - 8 - 8 = 240 below, 428 above -> below does not hold 400, but above does
    expect(below.placement).toBe("above");
    const tight = computePlacement({ ...base, viewport: { width: 1280, height: 420 }, trigger: trigger(150) });
    expect(tight.placement === "below" ? (tight.top ?? 0) + tight.maxHeight : 420 - (tight.bottom ?? 0) - tight.maxHeight).toBeGreaterThanOrEqual(64);
    expect(tight.placement === "below" ? (tight.top ?? 0) + tight.maxHeight : 0).toBeLessThanOrEqual(420 - 8);
  });

  it("keeps a trigger near the right edge fully inside the viewport horizontally", () => {
    const p = computePlacement({ ...base, trigger: trigger(120, 1200, 44, 60) });
    expect(p.left + p.width).toBeLessThanOrEqual(1280 - 8);
    expect(p.left).toBeGreaterThanOrEqual(8);
  });

  it("narrows on a phone and stays inside both edges (360px)", () => {
    const p = computePlacement({ ...base, viewport: { width: 360, height: 700 }, trigger: trigger(150, 16, 44, 200) });
    expect(p.width).toBe(344);
    expect(p.left).toBe(8); // the panel is as wide as the viewport allows, so it sits on the margin
    expect(p.left + p.width).toBeLessThanOrEqual(360 - 8);
  });

  it("reports the trigger as gone when it scrolled behind the sticky header or below the viewport, so the caller can close instead of detaching", () => {
    expect(computePlacement({ ...base, trigger: trigger(10) }).triggerVisible).toBe(false); // bottom 54 <= 64: under the header
    expect(computePlacement({ ...base, trigger: trigger(900) }).triggerVisible).toBe(false);
    expect(computePlacement({ ...base, trigger: trigger(64) }).triggerVisible).toBe(true);
  });

  it("is deterministic and a long list simply caps at the design height", () => {
    const a = computePlacement({ ...base, desiredHeight: 400, trigger: trigger(100) });
    const b = computePlacement({ ...base, desiredHeight: 400, trigger: trigger(100) });
    expect(a).toEqual(b);
    expect(a.maxHeight).toBeLessThanOrEqual(400);
  });
});
