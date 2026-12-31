import { readFileSync } from "node:fs";
import { join } from "node:path";
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { BriefVision } from "./BriefVision";

/**
 * UX-3C.5CD R5.FIX5.B. PREPARED, NOT RUN by the implementer (Vitest is unavailable in the authoring environment).
 * Every Brief version number a user can read is the server's `displayNumber`. The persisted `version` stays internal.
 */
const vision = { title: "T", description: null, length: null, language: null, expertiseLevel: null } as unknown as React.ComponentProps<typeof BriefVision>["vision"];

describe("BriefVision version label", () => {
  it("shows the number it is given", () => {
    render(<BriefVision vision={vision} version={3} status="approved" />);
    expect(screen.getByText("Version 3")).toBeInTheDocument();
  });
  it("shows NO number when the history could not supply one (the persisted number is never substituted)", () => {
    render(<BriefVision vision={vision} version={null} status="approved" />);
    expect(screen.queryByText(/^Version \d/)).toBeNull();
  });
});

describe("the persisted `version` never reaches a user-facing Brief surface (source-level)", () => {
  const ws = join(__dirname, "..");
  const read = (p: string) => readFileSync(join(ws, p), "utf8");
  // Every `.version` read in these files, outside comments, must be a comparison / ordering - never rendered.
  const versionReads = (src: string) =>
    src
      .split("\n")
      .filter((l) => !l.trim().startsWith("//") && !l.trim().startsWith("*") && !l.trim().startsWith("/*"))
      .filter((l) => /\b\w+\.version\b/.test(l));

  it.each([
    ["brief/BriefVersionSwitcher.tsx"],
    ["brief/BriefVersionBar.tsx"],
    ["../studio/CourseJourney.tsx"],
  ])("%s renders display numbers only", (file) => {
    for (const line of versionReads(read(file))) {
      expect(line, `${file}: a persisted version is read outside a comparison`).toMatch(/[<>]\s*\w+\.version|\w+\.version\s*[<>]/);
    }
    expect(read(file)).toMatch(/displayNumber/);
  });

  it("the Brief panel passes the server's display number (never brief.version) to the header", () => {
    const panel = read("CanonicalBriefPanel.tsx");
    expect(panel).not.toMatch(/version=\{(brief|otherVersion)\.version\}/);
    expect(panel).toMatch(/version=\{displayNumberOf\(brief\.id\)\}/);
    expect(panel).toMatch(/version=\{displayNumberOf\(otherVersion\.id\)\}/);
  });
});
