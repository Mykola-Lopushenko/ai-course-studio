import { describe, expect, it } from "vitest";
import { FIT_SLACK_PX, chooseNavMode, contentWidth } from "./briefSectionMode";

/** UX-3C.5CD.R5.FIX7. The pure rule that chooses between the horizontal bar and the compact selector. It proves the RULE; real layout needs the browser check. */
describe("chooseNavMode", () => {
  it("keeps the horizontal bar only when every label fits with the comfort slack, otherwise the selector", () => {
    expect(chooseNavMode({ available: 800, required: 700 })).toBe("bar");
    expect(chooseNavMode({ available: 700 + FIT_SLACK_PX, required: 700 })).toBe("bar"); // exactly comfortable
    expect(chooseNavMode({ available: 700 + FIT_SLACK_PX - 1, required: 700 })).toBe("select"); // one pixel short of comfortable
    expect(chooseNavMode({ available: 700, required: 700 })).toBe("select"); // fits exactly, but not comfortably
    expect(chooseNavMode({ available: 358, required: 700 })).toBe("select"); // a 360px phone
    expect(chooseNavMode({ available: 358, required: 357 })).toBe("select"); // zoom / longer labels push a short list over too
  });
  it("is a function of the two measurements only, so a mode change cannot change its own inputs (no oscillation)", () => {
    for (const available of [300, 358, 700, 716, 717, 900]) {
      const first = chooseNavMode({ available, required: 700 });
      for (let i = 0; i < 5; i += 1) expect(chooseNavMode({ available, required: 700 })).toBe(first);
    }
  });
  it("monotonic: widening never turns the bar back into the selector, and longer labels never turn the selector into the bar", () => {
    let seenBar = false;
    for (let available = 300; available <= 1000; available += 4) {
      const mode = chooseNavMode({ available, required: 640 });
      if (mode === "bar") seenBar = true;
      else expect(seenBar).toBe(false);
    }
    expect(seenBar).toBe(true);
    expect(chooseNavMode({ available: 800, required: 700 })).toBe("bar");
    expect(chooseNavMode({ available: 800, required: 790 })).toBe("select");
  });
  it("no layout (zero or unmeasured widths, e.g. display:none from lg up or jsdom) is not an overflow: the bar is kept", () => {
    expect(chooseNavMode({ available: 0, required: 700 })).toBe("bar");
    expect(chooseNavMode({ available: 360, required: 0 })).toBe("bar");
    expect(chooseNavMode({ available: Number.NaN, required: 700 })).toBe("bar");
  });
});

describe("contentWidth", () => {
  it("is the client width minus the horizontal padding; unparseable padding counts as zero", () => {
    expect(contentWidth(390, "16px", "16px")).toBe(358);
    expect(contentWidth(390, "24px", "24px")).toBe(342);
    expect(contentWidth(390, "", "")).toBe(390);
    expect(contentWidth(10, "16px", "16px")).toBe(0);
  });
});
