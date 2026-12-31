import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import * as icons from "./icons";

const ORIGINAL_EXPORTS = [
  "IconSparkles",
  "IconLayers",
  "IconFileText",
  "IconLayout",
  "IconMic",
  "IconVideo",
  "IconPackage",
  "IconCheckCircle",
  "IconSliders",
  "IconUsers",
  "IconSearch",
  "IconMonitor",
  "IconClock",
  "IconArrowRight",
  "IconX",
  "IconSave",
  "IconDownload",
  "IconLink",
  "IconUpload",
  "IconTrash",
  "IconEdit",
  "IconPlus",
  "IconAlertTriangle",
  "IconRefresh",
  "IconChevronUp",
  "IconChevronDown",
  "IconLoader",
  "IconMoreHorizontal",
  "IconBold",
  "IconItalic",
  "IconHeading",
  "IconListBulleted",
  "IconListNumbered",
  "IconHornet",
  "IconCompress",
] as const;

/** UX-2B additions (application shell). Appended deliberately; the original 35 above are unchanged. */
const UX_2B_EXPORTS = [
  "IconDashboard",
  "IconLibrary",
  "IconWallet",
  "IconSettings",
  "IconMenu",
  "IconSun",
  "IconMoon",
  "IconCoins",
  "IconUser",
  "IconLogOut",
] as const;

const EXPECTED_EXPORTS = [...ORIGINAL_EXPORTS, ...UX_2B_EXPORTS] as const;

type IconName = (typeof EXPECTED_EXPORTS)[number];
const LUCIDE_BACKED = EXPECTED_EXPORTS.filter((name) => name !== "IconHornet");

function renderIcon(name: IconName, props: Record<string, unknown> = {}): SVGSVGElement {
  const Icon = icons[name] as unknown as (props: Record<string, unknown>) => JSX.Element;
  const { container } = render(<Icon {...props} />);
  const svg = container.querySelector("svg");
  if (!svg) throw new Error(`${name} did not render an <svg>`);
  return svg;
}

describe("icon exports", () => {
  it("preserves exactly the 35 existing Icon* exports and adds exactly the 10 UX-2B wrappers", () => {
    const actual = Object.keys(icons).filter((key) => /^Icon[A-Z]/.test(key));
    expect([...actual].sort()).toEqual([...EXPECTED_EXPORTS].sort());
    expect(ORIGINAL_EXPORTS).toHaveLength(35);
    expect(UX_2B_EXPORTS).toHaveLength(10);
    expect(EXPECTED_EXPORTS).toHaveLength(45);
  });

  it.each(EXPECTED_EXPORTS)("%s renders an svg", (name) => {
    expect(renderIcon(name).tagName.toLowerCase()).toBe("svg");
  });
});

describe("Lucide-backed icons", () => {
  it.each(LUCIDE_BACKED)("%s has Lucide defaults: 24px, stroke 1.75, decorative", (name) => {
    const svg = renderIcon(name);
    expect(svg.getAttribute("width")).toBe("24");
    expect(svg.getAttribute("height")).toBe("24");
    expect(svg.getAttribute("viewBox")).toBe("0 0 24 24");
    expect(svg.getAttribute("stroke-width")).toBe("1.75");
    expect(svg.getAttribute("aria-hidden")).toBe("true");
    expect(svg.classList.contains("lucide")).toBe(true);
  });

  it.each(LUCIDE_BACKED)("%s accepts consumer className and strokeWidth overrides", (name) => {
    const svg = renderIcon(name, { className: "h-4 w-4 shrink-0", strokeWidth: 2.25 });
    expect(svg.classList.contains("h-4")).toBe(true);
    expect(svg.classList.contains("w-4")).toBe(true);
    expect(svg.classList.contains("shrink-0")).toBe(true);
    expect(svg.getAttribute("stroke-width")).toBe("2.25");
  });

  it("is not hidden from assistive technology when given an accessible name", () => {
    const svg = renderIcon("IconSearch", { "aria-label": "Search" });
    expect(svg.getAttribute("aria-label")).toBe("Search");
    expect(svg.getAttribute("aria-hidden")).toBeNull();
  });

  it("passes native svg attributes through", () => {
    const svg = renderIcon("IconPlus", { "data-testid": "plus", style: { color: "red" } });
    expect(svg.getAttribute("data-testid")).toBe("plus");
    expect(svg.style.color).toBe("red");
  });
});

describe("IconHornet (custom SVG preserved)", () => {
  it("is not Lucide-backed and keeps its original geometry and defaults", () => {
    const svg = renderIcon("IconHornet");
    expect(svg.classList.contains("lucide")).toBe(false);
    expect(svg.getAttribute("viewBox")).toBe("0 0 24 24");
    expect(svg.getAttribute("fill")).toBe("none");
    expect(svg.getAttribute("stroke")).toBe("currentColor");
    expect(svg.getAttribute("stroke-width")).toBe("1.75");
    expect(svg.getAttribute("stroke-linecap")).toBe("round");
    expect(svg.getAttribute("stroke-linejoin")).toBe("round");
    const paths = Array.from(svg.querySelectorAll("path")).map((p) => p.getAttribute("d"));
    expect(paths).toEqual([
      "M12 2.75 15 5.5v2.75L17.75 11 16 13.25v2L18 18l-2.75 2-3.25-1.25L8.75 20 6 18l2-2.75v-2L6.25 11 9 8.25V5.5Z",
      "M8.25 9.75h7.5M7.5 13h9",
      "M12 19.75V21.5",
      "M7.5 7l-3-1M16.5 7l3-1",
    ]);
  });

  it("accepts className and strokeWidth overrides", () => {
    const svg = renderIcon("IconHornet", { className: "h-4 w-4", strokeWidth: 2 });
    expect(svg.classList.contains("h-4")).toBe(true);
    expect(svg.getAttribute("stroke-width")).toBe("2");
  });
});
