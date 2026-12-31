import { describe, expect, it } from "vitest";
import {
  ariaCurrentFor,
  documentTitleFor,
  isExactPage,
  isInSection,
  normalizePath,
  NAV_ITEMS,
  pageNameFor,
  sectionLabelFor,
} from "./navigation";

describe("navigation metadata", () => {
  it("keeps the four existing destinations in order", () => {
    expect(NAV_ITEMS.map((item) => [item.label, item.to])).toEqual([
      ["Dashboard", "/app"],
      ["Courses", "/app/courses"],
      ["Billing", "/app/billing"],
      ["Settings", "/app/settings"],
    ]);
  });

  it("normalizes trailing slashes without touching the root", () => {
    expect(normalizePath("/app/")).toBe("/app");
    expect(normalizePath("/app/courses///")).toBe("/app/courses");
    expect(normalizePath("/")).toBe("/");
  });
});

describe("section and exact-page matching", () => {
  it("matches Dashboard on /app exactly and never on nested routes", () => {
    expect(isInSection("/app", "/app")).toBe(true);
    expect(isInSection("/app/", "/app")).toBe(true);
    expect(isInSection("/app/courses", "/app")).toBe(false);
    expect(isInSection("/app/billing", "/app")).toBe(false);
    expect(isInSection("/app/unknown", "/app")).toBe(false);
  });

  it.each(["/app/courses", "/app/courses/new", "/app/courses/abc", "/app/courses/abc/intake", "/app/courses/abc/lessons/xyz"])(
    "keeps Courses in its section on %s",
    (path) => {
      expect(isInSection(path, "/app/courses")).toBe(true);
    },
  );

  it("matches sections on a path-segment boundary only", () => {
    expect(isInSection("/app/courses-archive", "/app/courses")).toBe(false);
    expect(isInSection("/app/billing-history", "/app/billing")).toBe(false);
  });

  it("reports the exact page only for the destination's own URL", () => {
    expect(isExactPage("/app/courses", "/app/courses")).toBe(true);
    expect(isExactPage("/app/courses/", "/app/courses")).toBe(true);
    expect(isExactPage("/app/courses/abc", "/app/courses")).toBe(false);
  });

  it("uses aria-current=page on the exact page and aria-current=true on a nested page of the section", () => {
    expect(ariaCurrentFor("/app/courses", "/app/courses")).toBe("page");
    expect(ariaCurrentFor("/app/courses/abc", "/app/courses")).toBe("true");
    expect(ariaCurrentFor("/app/courses/new", "/app/courses")).toBe("true");
    expect(ariaCurrentFor("/app/billing", "/app/courses")).toBeUndefined();
    expect(ariaCurrentFor("/app/courses", "/app")).toBeUndefined();
  });
});

describe("workspace context and titles", () => {
  it("names the current section, or a neutral Workspace for unknown paths", () => {
    expect(sectionLabelFor("/app")).toBe("Dashboard");
    expect(sectionLabelFor("/app/courses/abc/intake")).toBe("Courses");
    expect(sectionLabelFor("/app/settings")).toBe("Settings");
    expect(sectionLabelFor("/app/nope")).toBe("Workspace");
  });

  it.each([
    ["/app", "Dashboard"],
    ["/app/courses", "Courses"],
    ["/app/courses/new", "New course"],
    ["/app/courses/abc", "Course"],
    ["/app/courses/abc/intake", "Course intake"],
    ["/app/courses/abc/lessons/xyz", "Lesson workspace"],
    ["/app/courses/abc/setup", "Setup"],
    ["/app/courses/abc/brief", "Brief"],
    ["/app/courses/abc/research", "Research"],
    ["/app/courses/abc/strategy", "Strategy"],
    ["/app/courses/abc/outline", "Outline"],
    ["/app/courses/abc/lessons", "Lessons"],
    ["/app/courses/abc/unknown", "Page not found"],
    ["/app/billing", "Billing"],
    ["/app/settings", "Settings"],
    ["/sign-in", "Sign in"],
    ["/app/does-not-exist", "Page not found"],
    ["/anything-else", "Page not found"],
  ])("names %s as %s", (path, name) => {
    expect(pageNameFor(path)).toBe(name);
  });

  it("formats document titles with the product name", () => {
    expect(documentTitleFor("/app/billing")).toBe("Billing · AI Course Builder");
    expect(documentTitleFor("/")).toBe("AI Course Builder");
  });
});

describe("case-insensitive matching (aligned with React Router)", () => {
  it("lower-cases for comparison only", () => {
    expect(normalizePath("/APP/Billing/")).toBe("/app/billing");
    expect(normalizePath("/")).toBe("/");
  });

  it("treats /APP as the Dashboard page, exactly", () => {
    expect(ariaCurrentFor("/APP", "/app")).toBe("page");
    expect(isInSection("/APP", "/app")).toBe(true);
    expect(isInSection("/APP/Courses", "/app")).toBe(false);
    expect(pageNameFor("/APP")).toBe("Dashboard");
    expect(sectionLabelFor("/APP")).toBe("Dashboard");
  });

  it("matches /APP/Billing as the exact Billing page with a Billing title", () => {
    expect(ariaCurrentFor("/APP/Billing", "/app/billing")).toBe("page");
    expect(ariaCurrentFor("/APP/Billing", "/app")).toBeUndefined();
    expect(sectionLabelFor("/APP/Billing")).toBe("Billing");
    expect(documentTitleFor("/APP/Billing")).toBe("Billing · AI Course Builder");
  });

  it("keeps mixed-case nested Courses paths inside the Courses section", () => {
    expect(ariaCurrentFor("/App/COURSES", "/app/courses")).toBe("page");
    expect(ariaCurrentFor("/App/Courses/AbC", "/app/courses")).toBe("true");
    expect(ariaCurrentFor("/APP/courses/New", "/app/courses")).toBe("true");
    expect(sectionLabelFor("/APP/Courses/AbC/Intake")).toBe("Courses");
    expect(pageNameFor("/APP/Courses/New")).toBe("New course");
    expect(pageNameFor("/APP/Courses/AbC")).toBe("Course");
    expect(pageNameFor("/APP/Courses/AbC/INTAKE")).toBe("Course intake");
    expect(pageNameFor("/APP/Courses/AbC/Lessons/XyZ")).toBe("Lesson workspace");
  });

  it("matches mixed-case Settings paths", () => {
    expect(ariaCurrentFor("/App/SETTINGS", "/app/settings")).toBe("page");
    expect(ariaCurrentFor("/APP/Settings/", "/app/settings")).toBe("page");
    expect(sectionLabelFor("/APP/Settings")).toBe("Settings");
    expect(pageNameFor("/APP/Settings")).toBe("Settings");
  });

  it("still respects path-segment boundaries with mixed case", () => {
    expect(isInSection("/APP/Courses-Archive", "/app/courses")).toBe(false);
    expect(isInSection("/APP/BILLING-history", "/app/billing")).toBe(false);
    expect(ariaCurrentFor("/APPS", "/app")).toBeUndefined();
  });

  it("still treats unknown routes as unknown regardless of case", () => {
    expect(pageNameFor("/APP/Nope")).toBe("Page not found");
    expect(pageNameFor("/APP/Courses/a/b/c/d")).toBe("Page not found");
    expect(sectionLabelFor("/APP/Nope")).toBe("Workspace");
    expect(ariaCurrentFor("/APP/Nope", "/app")).toBeUndefined();
    expect(pageNameFor("/Sign-In")).toBe("Sign in");
  });
});
