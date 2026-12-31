import { describe, expect, it } from "vitest";
import {
  briefStatusLabel,
  buildBriefModel,
  computeReviewCounts,
  humanizeKey,
  kindLabel,
  progressPercent,
  summarizeEntries,
  truncate,
} from "./briefModel";

const now = new Date().toISOString();

describe("buildBriefModel", () => {
  it("returns an empty model for absent content", () => {
    const model = buildBriefModel(undefined);
    expect(model.vision.title).toBeNull();
    expect(model.extras).toEqual([]);
    expect(model.unknown).toEqual([]);
  });

  it("preserves non-object content verbatim", () => {
    expect(buildBriefModel("raw").unknown).toEqual([{ key: "content", value: "raw" }]);
  });

  it("extracts hero, audience and outcomes only from stored sections", () => {
    const model = buildBriefModel({
      basics: { title: " T ", description: "D", language: "en", estimatedLengthHours: 1, format: "video" },
      audienceAndGoals: { targetAudience: "A", audienceExpertiseLevel: "advanced_beginner", learningOutcomes: ["x"] },
    });
    expect(model.vision).toEqual({ title: "T", description: "D", language: "English", length: "1 hour", expertiseLevel: "Advanced Beginner" });
    expect(model.audience).toBe("A");
    expect(model.outcomes).toEqual(["x"]);
    expect(model.extras).toEqual([{ id: "basics", title: "Course basics", entries: [{ key: "format", value: "video" }] }]);
  });

  it("hands wrongly typed values on instead of dropping them", () => {
    const model = buildBriefModel({
      basics: { title: 7, estimatedLengthHours: "six" },
      audienceAndGoals: { learningOutcomes: "one outcome" },
      adoptedRecommendations: "nope",
      extraTop: 1,
    });
    expect(model.vision.title).toBeNull();
    expect(model.outcomes).toBeNull();
    expect(model.extras.flatMap((s) => s.entries.map((e) => e.key)).sort()).toEqual(["estimatedLengthHours", "learningOutcomes", "title"]);
    expect(model.unknown.map((u) => u.key)).toEqual(["adoptedRecommendations", "extraTop"]);
  });

  it("treats empty strings, nulls and empty arrays as nothing to preserve or present", () => {
    const model = buildBriefModel({ basics: { title: "", description: null, language: " " }, audienceAndGoals: { learningOutcomes: [] } });
    expect(model.vision.title).toBeNull();
    expect(model.outcomes).toBeNull();
    expect(model.extras).toEqual([]);
  });

  it("orders known style and research fields first and keeps unknown keys", () => {
    const model = buildBriefModel({
      styleAndConstraints: { knownCompetitors: ["c"], teachingStyle: "s", odd: 1 },
      researchAndSources: { sourceNotes: "n", includeMarketResearch: false },
    });
    expect(model.teaching.map((e) => e.key)).toEqual(["teachingStyle", "knownCompetitors", "odd"]);
    expect(model.research.map((e) => e.key)).toEqual(["includeMarketResearch", "sourceNotes"]);
  });
});

describe("review helpers", () => {
  const rec = (key: string) => ({ key, kind: "recommendation" as const, summary: key });
  const decision = (key: string, action: "pending" | "accepted" | "ignored") =>
    ({ id: `d-${key}`, canonicalBriefVersionId: "b", recommendationKey: key, action, editedValueJson: null, decidedAt: null, createdAt: now }) as never;
  const question = (id: string, status: "pending" | "answered" | "skipped") =>
    ({ id, canonicalBriefVersionId: "b", question: id, reasonContext: null, answerText: null, status, answeredAt: null, createdAt: now }) as never;

  it("counts a missing decision as pending, never as ignored", () => {
    const decisions = new Map([["a", decision("a", "accepted")]]);
    const counts = computeReviewCounts([rec("a"), rec("b")], decisions, [question("q1", "pending"), question("q2", "skipped")]);
    expect(counts).toMatchObject({ total: 4, remaining: 2, resolved: 2, recommendationsPending: 1, questionsPending: 1 });
  });

  it("never divides by zero", () => {
    expect(progressPercent({ total: 0, resolved: 0 })).toBe(100);
    expect(progressPercent({ total: 4, resolved: 1 })).toBe(25);
  });

  it("labels kinds and statuses readably and preserves unknown values", () => {
    expect(kindLabel("missing_information")).toBe("Missing information");
    expect(kindLabel("brand_new")).toBe("Brand New");
    expect(briefStatusLabel("approved")).toEqual({ label: "Confirmed", tone: "success" });
    expect(briefStatusLabel("stale").tone).toBe("warning");
    expect(briefStatusLabel("waived").label).toBe("Waived");
    expect(briefStatusLabel("something_else").label).toBe("Something Else");
  });
});

describe("text helpers", () => {
  it("truncates only long text and humanizes keys", () => {
    expect(truncate("short")).toBe("short");
    expect(truncate("x".repeat(200)).endsWith("…")).toBe(true);
    expect(humanizeKey("someNewKey")).toBe("Some new key");
  });

  it("summarizes entries without inventing values", () => {
    expect(
      summarizeEntries([
        { key: "includeMarketResearch", value: true },
        { key: "sourceLinks", value: ["a", "b"] },
        { key: "sourceNotes", value: "n" },
      ]),
    ).toBe("Market research included: Yes · Source links (2) · Source notes: n");
  });
});
