import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import {
  COMPLETED_INTAKE_DRAFT_BACKED_FIELDS,
  COMPLETED_INTAKE_EDITABLE_FIELDS,
  COMPLETED_INTAKE_REVISION_MAX_LENGTH,
  INTAKE_SYNC_STATES,
  buildPersistedIntakeDraft,
  canonicalizeCompletedIntakeProjection,
  classifyIntakeSync,
  collectPreservedSnapshotExtras,
  completedIntakeProjectionsEqual,
  completedIntakeRequestSchema,
  completedIntakeResponseSchema,
  completedIntakeStateSchema,
  formatCompletedIntakeRevision,
  isPreservableJson,
  parseCompletedIntakeRevision,
  projectLiveIntake,
  projectSnapshotData,
  serializeCompletedIntakeSnapshot,
  stableStringify,
  type CompletedIntakeState,
  type LiveIntakeSource,
} from "../src/schemas/completedIntake";
import { courseIntakeMetaSchema, destinationPlatformSchema, audienceExpertiseLevelSchema } from "../src/schemas/course";

const HASH = "a".repeat(64);

function rawState(): Record<string, Record<string, unknown>> {
  return {
    basics: {
      title: "API Basics",
      language: "en",
      estimatedLengthHours: 4,
      destinationPlatform: "udemy",
      destinationPlatformOther: null,
      format: null,
      description: "Intro to APIs",
    },
    audienceAndGoals: {
      targetAudience: "Junior developers",
      audienceExpertiseLevel: "beginner",
      learningOutcomes: ["Build a REST API", "Test it"],
      commercialGoal: null,
    },
    styleAndConstraints: {
      teachingStyle: "Hands-on",
      constraints: null,
      prohibitedContent: null,
      knownCompetitors: [],
      userInstructions: null,
    },
    researchAndSources: { includeMarketResearch: false, sourceLinks: ["https://example.com/a"], sourceNotes: null },
  };
}
const parseState = (raw: unknown) => completedIntakeStateSchema.safeParse(raw);
function okState(raw: unknown = rawState()): CompletedIntakeState {
  const r = parseState(raw);
  if (!r.success) throw new Error(JSON.stringify(r.error.issues));
  return r.data;
}
function mutated(section: string, key: string, value: unknown): Record<string, Record<string, unknown>> {
  const s = rawState();
  (s[section] as Record<string, unknown>)[key] = value;
  return s;
}
function liveSource(state: CompletedIntakeState, draftOverride?: unknown): LiveIntakeSource {
  return {
    title: state.basics.title,
    language: state.basics.language,
    format: state.basics.format,
    description: state.basics.description,
    targetAudience: state.audienceAndGoals.targetAudience,
    estimatedLengthHours: state.basics.estimatedLengthHours,
    destinationPlatform: state.basics.destinationPlatform,
    intakeDraft: draftOverride !== undefined ? draftOverride : buildPersistedIntakeDraft(null, state),
  };
}
const canon = (state: CompletedIntakeState) => canonicalizeCompletedIntakeProjection(state);

describe("completed intake state schema: the 19 editable fields", () => {
  it("defines exactly the 19 approved fields in the four-section structure", () => {
    expect(Object.keys(COMPLETED_INTAKE_EDITABLE_FIELDS)).toEqual(["basics", "audienceAndGoals", "styleAndConstraints", "researchAndSources"]);
    expect(Object.values(COMPLETED_INTAKE_EDITABLE_FIELDS).flat()).toHaveLength(19);
    const state = okState();
    for (const [section, fields] of Object.entries(COMPLETED_INTAKE_EDITABLE_FIELDS)) {
      expect(Object.keys((state as Record<string, object>)[section]!).sort()).toEqual([...fields].sort());
    }
  });

  it("maps seven fields to Course columns and twelve to intakeDraft", () => {
    const draftBacked = Object.values(COMPLETED_INTAKE_DRAFT_BACKED_FIELDS).flat();
    expect(draftBacked).toHaveLength(12);
    const columnBacked = Object.values(COMPLETED_INTAKE_EDITABLE_FIELDS).flat().filter((f) => !draftBacked.includes(f));
    expect(columnBacked.sort()).toEqual(["description", "destinationPlatform", "estimatedLengthHours", "format", "language", "targetAudience", "title"]);
  });

  const mutations: Array<[string, string, unknown]> = [
    ["basics", "title", "Another"],
    ["basics", "language", "fr"],
    ["basics", "estimatedLengthHours", 9],
    ["basics", "destinationPlatform", "kajabi"],
    ["basics", "format", "Video"],
    ["basics", "description", "Different"],
    ["audienceAndGoals", "targetAudience", "Seniors"],
    ["audienceAndGoals", "audienceExpertiseLevel", "advanced"],
    ["audienceAndGoals", "learningOutcomes", ["Only one"]],
    ["audienceAndGoals", "commercialGoal", "Grow"],
    ["styleAndConstraints", "teachingStyle", "Lecture"],
    ["styleAndConstraints", "constraints", "No jargon"],
    ["styleAndConstraints", "prohibitedContent", "None"],
    ["styleAndConstraints", "knownCompetitors", ["Acme"]],
    ["styleAndConstraints", "userInstructions", "Be brief"],
    ["researchAndSources", "includeMarketResearch", true],
    ["researchAndSources", "sourceLinks", ["https://example.com/b"]],
    ["researchAndSources", "sourceNotes", "notes"],
  ];
  it.each(mutations)("every editable field affects the canonical projection: %s.%s", (section, key, value) => {
    expect(canon(okState(mutated(section, key, value)))).not.toBe(canon(okState()));
  });
  it("destinationPlatformOther affects the projection while the platform is other", () => {
    const a = rawState();
    a.basics!.destinationPlatform = "other";
    a.basics!.destinationPlatformOther = "Own site";
    const b = rawState();
    b.basics!.destinationPlatform = "other";
    b.basics!.destinationPlatformOther = "Other site";
    expect(canon(okState(a))).not.toBe(canon(okState(b)));
  });

  const required: Array<[string, string]> = [
    ["basics", "title"],
    ["basics", "language"],
    ["basics", "estimatedLengthHours"],
    ["basics", "destinationPlatform"],
    ["basics", "description"],
    ["audienceAndGoals", "targetAudience"],
    ["audienceAndGoals", "audienceExpertiseLevel"],
    ["audienceAndGoals", "learningOutcomes"],
    ["styleAndConstraints", "teachingStyle"],
  ];
  it.each(required)("a required value cannot be cleared or omitted: %s.%s", (section, key) => {
    expect(parseState(mutated(section, key, null)).success).toBe(false);
    const omitted = rawState();
    delete omitted[section]![key];
    expect(parseState(omitted).success).toBe(false);
    if (typeof rawState()[section]![key] === "string") expect(parseState(mutated(section, key, "   ")).success).toBe(false);
  });
  it("rejects zero, negative and fractional lengths and an empty learning-outcome list", () => {
    for (const v of [0, -1, 1.5, "4"]) expect(parseState(mutated("basics", "estimatedLengthHours", v)).success).toBe(false);
    expect(parseState(mutated("audienceAndGoals", "learningOutcomes", [])).success).toBe(false);
  });

  it("every optional key must be present explicitly, and an explicit null / empty / whitespace string clears it", () => {
    const optional: Array<[string, string]> = [
      ["basics", "destinationPlatformOther"],
      ["basics", "format"],
      ["audienceAndGoals", "commercialGoal"],
      ["styleAndConstraints", "constraints"],
      ["styleAndConstraints", "prohibitedContent"],
      ["styleAndConstraints", "userInstructions"],
      ["researchAndSources", "sourceNotes"],
    ];
    for (const [section, key] of optional) {
      const omitted = rawState();
      delete omitted[section]![key];
      expect(parseState(omitted).success, `${section}.${key} omitted`).toBe(false);
      for (const empty of [null, "", "   "]) {
        const r = parseState(mutated(section, key, empty));
        expect(r.success).toBe(true);
        expect((r.success ? ((r.data as Record<string, Record<string, unknown>>)[section] as Record<string, unknown>)[key] : "x")).toBeNull();
      }
    }
    const noResearchFlag = rawState();
    delete noResearchFlag.researchAndSources!.includeMarketResearch;
    expect(parseState(noResearchFlag).success).toBe(false);
  });

  it("clears optional lists with an explicit empty array but requires the key", () => {
    const s = rawState();
    s.researchAndSources!.sourceLinks = [];
    s.styleAndConstraints!.knownCompetitors = [];
    expect(parseState(s).success).toBe(true);
    const omitted = rawState();
    delete omitted.styleAndConstraints!.knownCompetitors;
    expect(parseState(omitted).success).toBe(false);
  });

  it("preserves list order and duplicates", () => {
    const state = okState(mutated("audienceAndGoals", "learningOutcomes", ["B", "A", "B", "A"]));
    expect(state.audienceAndGoals.learningOutcomes).toEqual(["B", "A", "B", "A"]);
    const links = okState(mutated("researchAndSources", "sourceLinks", ["https://x.example/2", "https://x.example/1", "https://x.example/2"]));
    expect(links.researchAndSources.sourceLinks).toEqual(["https://x.example/2", "https://x.example/1", "https://x.example/2"]);
    const reordered = okState(mutated("audienceAndGoals", "learningOutcomes", ["A", "B", "B", "A"]));
    expect(canon(reordered)).not.toBe(canon(state));
  });

  it("rejects invalid list entries (empty after trim, non-string, invalid URL)", () => {
    expect(parseState(mutated("audienceAndGoals", "learningOutcomes", ["ok", "   "])).success).toBe(false);
    expect(parseState(mutated("audienceAndGoals", "learningOutcomes", ["ok", 3])).success).toBe(false);
    expect(parseState(mutated("styleAndConstraints", "knownCompetitors", [""])).success).toBe(false);
    expect(parseState(mutated("researchAndSources", "sourceLinks", ["not a url"])).success).toBe(false);
    expect(parseState(mutated("researchAndSources", "sourceLinks", [""])).success).toBe(false);
  });

  it("trims boundary whitespace, keeps internal whitespace and case", () => {
    const state = okState(mutated("basics", "title", "  Intro   to  APIs  "));
    expect(state.basics.title).toBe("Intro   to  APIs");
    const cased = okState(mutated("basics", "title", "API basics"));
    expect(canon(cased)).not.toBe(canon(okState()));
    const trimmedItems = okState(mutated("audienceAndGoals", "learningOutcomes", ["  one  ", "two"]));
    expect(trimmedItems.audienceAndGoals.learningOutcomes).toEqual(["one", "two"]);
  });

  it("keeps false distinct from null and from true", () => {
    expect(okState(mutated("researchAndSources", "includeMarketResearch", false)).researchAndSources.includeMarketResearch).toBe(false);
    const asNull = okState(mutated("researchAndSources", "includeMarketResearch", null));
    expect(asNull.researchAndSources.includeMarketResearch).toBeNull();
    expect(canon(asNull)).not.toBe(canon(okState()));
    expect(canon(okState(mutated("researchAndSources", "includeMarketResearch", true)))).not.toBe(canon(okState()));
  });

  it("enforces the existing maximum lengths", () => {
    expect(parseState(mutated("basics", "title", "x".repeat(201))).success).toBe(false);
    expect(parseState(mutated("basics", "title", "x".repeat(200))).success).toBe(true);
    expect(parseState(mutated("basics", "language", "x".repeat(51))).success).toBe(false);
    expect(parseState(mutated("basics", "description", "x".repeat(5001))).success).toBe(false);
    expect(parseState(mutated("basics", "format", "x".repeat(201))).success).toBe(false);
    expect(parseState(mutated("audienceAndGoals", "targetAudience", "x".repeat(2001))).success).toBe(false);
    expect(parseState(mutated("audienceAndGoals", "commercialGoal", "x".repeat(1001))).success).toBe(false);
    expect(parseState(mutated("styleAndConstraints", "teachingStyle", "x".repeat(201))).success).toBe(false);
    expect(parseState(mutated("styleAndConstraints", "constraints", "x".repeat(2001))).success).toBe(false);
    expect(parseState(mutated("styleAndConstraints", "userInstructions", "x".repeat(2001))).success).toBe(false);
    expect(parseState(mutated("researchAndSources", "sourceNotes", "x".repeat(2001))).success).toBe(false);
  });

  it("accepts every existing destination platform and expertise level and rejects unknown ones", () => {
    for (const platform of destinationPlatformSchema.options) {
      const s = rawState();
      s.basics!.destinationPlatform = platform;
      s.basics!.destinationPlatformOther = platform === "other" ? "Own site" : null;
      expect(parseState(s).success, platform).toBe(true);
    }
    for (const level of audienceExpertiseLevelSchema.options) expect(parseState(mutated("audienceAndGoals", "audienceExpertiseLevel", level)).success).toBe(true);
    expect(parseState(mutated("basics", "destinationPlatform", "tiktok")).success).toBe(false);
    expect(parseState(mutated("audienceAndGoals", "audienceExpertiseLevel", "expert")).success).toBe(false);
  });

  it("requires destinationPlatformOther only when the platform is other, and drops an inactive value from the normalized state", () => {
    const needsOther = rawState();
    needsOther.basics!.destinationPlatform = "other";
    expect(parseState(needsOther).success).toBe(false);
    needsOther.basics!.destinationPlatformOther = "   ";
    expect(parseState(needsOther).success).toBe(false);
    needsOther.basics!.destinationPlatformOther = " Own site ";
    const ok = parseState(needsOther);
    expect(ok.success && ok.data.basics.destinationPlatformOther).toBe("Own site");
    const inactive = okState(mutated("basics", "destinationPlatformOther", "Stale value"));
    expect(inactive.basics.destinationPlatformOther).toBeNull();
    expect(canon(inactive)).toBe(canon(okState()));
  });

  it("rejects unknown keys at the root, state, section levels and in the request", () => {
    expect(parseState({ ...rawState(), extra: 1 }).success).toBe(false);
    for (const section of ["basics", "audienceAndGoals", "styleAndConstraints", "researchAndSources"]) {
      const s = rawState();
      s[section]!.unexpected = "x";
      expect(parseState(s).success, section).toBe(false);
    }
    const base = { baseRevision: `v1.snap1.${HASH}`, mode: "save", state: rawState() };
    expect(completedIntakeRequestSchema.safeParse(base).success).toBe(true);
    expect(completedIntakeRequestSchema.safeParse({ ...base, extra: true }).success).toBe(false);
    expect(completedIntakeRequestSchema.safeParse({ ...base, mode: "merge" }).success).toBe(false);
    expect(completedIntakeRequestSchema.safeParse({ baseRevision: base.baseRevision, mode: "save" }).success).toBe(false);
  });
});

describe("revision token parsing (C4)", () => {
  it("accepts a valid v1 token and a no-snapshot token", () => {
    expect(parseCompletedIntakeRevision(`v1.cm9abcDEF_-123.${HASH}`)).toEqual({ kind: "v1", snapshotId: "cm9abcDEF_-123", hash: HASH });
    expect(parseCompletedIntakeRevision(`v1.-.${HASH}`)).toEqual({ kind: "v1", snapshotId: null, hash: HASH });
  });
  it.each([
    ["empty", ""],
    ["no segments", "v1"],
    ["missing hash", "v1.snap"],
    ["extra segment", `v1.snap.${HASH}.x`],
    ["not a version", `x1.snap.${HASH}`],
    ["uppercase hash", `v1.snap.${"A".repeat(64)}`],
    ["short hash", `v1.snap.${"a".repeat(63)}`],
    ["long hash", `v1.snap.${"a".repeat(65)}`],
    ["non-hex hash", `v1.snap.${"g".repeat(64)}`],
    ["invalid snapshot character", `v1.sn@p.${HASH}`],
    ["empty snapshot segment", `v1..${HASH}`],
    ["snapshot segment too long", `v1.${"s".repeat(65)}.${HASH}`],
    ["whitespace", ` v1.snap.${HASH}`],
  ])("classifies an invalid structure as malformed: %s", (_name, token) => {
    expect(parseCompletedIntakeRevision(token)).toEqual({ kind: "malformed" });
  });
  it("classifies a structurally valid token of another version as unsupported (not malformed)", () => {
    expect(parseCompletedIntakeRevision(`v2.snap.${HASH}`)).toEqual({ kind: "unsupported", version: "2" });
    expect(parseCompletedIntakeRevision(`v01.snap.${HASH}`)).toEqual({ kind: "unsupported", version: "01" });
    expect(parseCompletedIntakeRevision(`v10.-.${HASH}`)).toEqual({ kind: "unsupported", version: "10" });
  });
  it("rejects an excessive token length at the request boundary and never exceeds 160 when formatted", () => {
    expect(COMPLETED_INTAKE_REVISION_MAX_LENGTH).toBe(160);
    const long = `v1.${"s".repeat(64)}.${HASH}${"0".repeat(40)}`;
    expect(long.length).toBeGreaterThan(160);
    expect(parseCompletedIntakeRevision(long)).toEqual({ kind: "malformed" });
    const request = (baseRevision: string) => completedIntakeRequestSchema.safeParse({ baseRevision, mode: "save", state: rawState() });
    expect(request(long).success).toBe(false);
    expect(formatCompletedIntakeRevision("s".repeat(64), HASH).length).toBeLessThanOrEqual(160);
  });
  it("lets an unsupported version through the request schema but rejects a malformed one", () => {
    const request = (baseRevision: string) => completedIntakeRequestSchema.safeParse({ baseRevision, mode: "save", state: rawState() });
    expect(request(`v2.snap.${HASH}`).success).toBe(true);
    expect(request("garbage").success).toBe(false);
    expect(request(`v1.snap.${"A".repeat(64)}`).success).toBe(false);
  });
  it("formats and parses round-trip, and refuses unrepresentable parts", () => {
    const token = formatCompletedIntakeRevision("snap1", HASH);
    expect(token).toBe(`v1.snap1.${HASH}`);
    expect(parseCompletedIntakeRevision(token)).toEqual({ kind: "v1", snapshotId: "snap1", hash: HASH });
    expect(formatCompletedIntakeRevision(null, HASH)).toBe(`v1.-.${HASH}`);
    expect(() => formatCompletedIntakeRevision("bad id", HASH)).toThrow();
    expect(() => formatCompletedIntakeRevision("snap", "XYZ")).toThrow();
  });
});

describe("canonical serialization", () => {
  it("is deterministic and independent of incoming key order", () => {
    const forward = okState();
    const reversed = okState({
      researchAndSources: { sourceNotes: null, sourceLinks: ["https://example.com/a"], includeMarketResearch: false },
      styleAndConstraints: { userInstructions: null, knownCompetitors: [], prohibitedContent: null, constraints: null, teachingStyle: "Hands-on" },
      audienceAndGoals: { commercialGoal: null, learningOutcomes: ["Build a REST API", "Test it"], audienceExpertiseLevel: "beginner", targetAudience: "Junior developers" },
      basics: { description: "Intro to APIs", format: null, destinationPlatformOther: null, destinationPlatform: "udemy", estimatedLengthHours: 4, language: "en", title: "API Basics" },
    });
    expect(canon(reversed)).toBe(canon(forward));
  });
  it("emits a fixed shape: fixed order, explicit nulls and arrays, no whitespace", () => {
    expect(canon(okState())).toBe(
      '{"basics":{"title":"API Basics","language":"en","estimatedLengthHours":4,"destinationPlatform":"udemy","destinationPlatformOther":null,"format":null,"description":"Intro to APIs"},' +
        '"audienceAndGoals":{"targetAudience":"Junior developers","audienceExpertiseLevel":"beginner","learningOutcomes":["Build a REST API","Test it"],"commercialGoal":null},' +
        '"styleAndConstraints":{"teachingStyle":"Hands-on","constraints":null,"prohibitedContent":null,"knownCompetitors":[],"userInstructions":null},' +
        '"researchAndSources":{"includeMarketResearch":false,"sourceLinks":["https://example.com/a"],"sourceNotes":null}}',
    );
  });
  it("treats absent, null and empty optional text, and absent and empty lists, as equal in a projection", () => {
    const a = projectLiveIntake({ ...liveSource(okState()), intakeDraft: { styleAndConstraints: { teachingStyle: "Hands-on", constraints: "" }, researchAndSources: { sourceLinks: ["https://example.com/a"], includeMarketResearch: false } , audienceAndGoals: { audienceExpertiseLevel: "beginner", learningOutcomes: ["Build a REST API", "Test it"] } } });
    const b = projectLiveIntake({ ...liveSource(okState()), intakeDraft: { styleAndConstraints: { teachingStyle: "Hands-on", constraints: null, knownCompetitors: [] }, researchAndSources: { sourceLinks: ["https://example.com/a"], includeMarketResearch: false }, audienceAndGoals: { audienceExpertiseLevel: "beginner", learningOutcomes: ["Build a REST API", "Test it"] } } });
    expect(a.ok && b.ok && completedIntakeProjectionsEqual(a.value, b.value)).toBe(true);
  });
  it("preserves unicode and internal whitespace byte for byte (no Unicode normalization)", () => {
    const composed = okState(mutated("basics", "title", "Café"));
    const decomposed = okState(mutated("basics", "title", "Café"));
    expect(canon(composed)).not.toBe(canon(decomposed));
  });
  it("stableStringify sorts keys but keeps array order", () => {
    expect(stableStringify({ b: 1, a: [2, 1], c: { z: null, y: "x" } })).toBe('{"a":[2,1],"b":1,"c":{"y":"x","z":null}}');
  });
});

describe("live projection (stored data)", () => {
  it("reads Course columns for the seven column-backed fields and ignores draft duplicates", () => {
    const state = okState();
    const draft = buildPersistedIntakeDraft(null, state) as Record<string, Record<string, unknown>>;
    draft.basics = { title: "Stale duplicate", language: "xx" };
    const live = projectLiveIntake(liveSource(state, draft));
    expect(live.ok && live.value.basics.title).toBe("API Basics");
    expect(live.ok && live.value.basics.language).toBe("en");
  });
  it("excludes an inactive destinationPlatformOther from the projection", () => {
    const state = okState();
    const draft = buildPersistedIntakeDraft(null, state) as Record<string, Record<string, unknown>>;
    draft.basics = { destinationPlatformOther: "Own site" };
    const live = projectLiveIntake(liveSource(state, draft));
    expect(live.ok && live.value.basics.destinationPlatformOther).toBeNull();
    expect(live.ok && canonicalizeCompletedIntakeProjection(live.value)).toBe(canon(state));
  });
  it.each([
    ["draft is an array", [] as unknown],
    ["draft is a string", "x"],
    ["section is a string", { basics: "x" }],
    ["learningOutcomes is a string", { audienceAndGoals: { learningOutcomes: "a" } }],
    ["learningOutcomes has a number", { audienceAndGoals: { learningOutcomes: ["a", 1] } }],
    ["includeMarketResearch is a string", { researchAndSources: { includeMarketResearch: "false" } }],
    ["teachingStyle is a number", { styleAndConstraints: { teachingStyle: 5 } }],
    ["expertise level not an enum value", { audienceAndGoals: { audienceExpertiseLevel: "expert" } }],
  ])("is unreadable (never repaired) when %s", (_name, draft) => {
    expect(projectLiveIntake(liveSource(okState(), draft)).ok).toBe(false);
  });
  it("is unreadable for a column of the wrong shape", () => {
    expect(projectLiveIntake({ ...liveSource(okState()), destinationPlatform: "tiktok" }).ok).toBe(false);
    expect(projectLiveIntake({ ...liveSource(okState()), estimatedLengthHours: 1.5 }).ok).toBe(false);
  });
  it("reads a null or empty draft as an empty (readable) draft", () => {
    expect(projectLiveIntake(liveSource(okState(), null)).ok).toBe(true);
    expect(projectLiveIntake(liveSource(okState(), {})).ok).toBe(true);
  });
});

describe("structured snapshot projection and serialization", () => {
  const legacySnapshot = {
    basics: { title: "API Basics", language: "en", estimatedLengthHours: 4, destinationPlatform: "udemy", destinationPlatformOther: "Own site", description: "Intro to APIs" },
    audienceAndGoals: { targetAudience: "Junior developers", audienceExpertiseLevel: "beginner", learningOutcomes: ["Build a REST API", "Test it"] },
    styleAndConstraints: { teachingStyle: "Hands-on" },
    researchAndSources: { includeMarketResearch: false, sourceLinks: ["https://example.com/a"] },
  };
  it("reads the legacy structured snapshot shape", () => {
    const p = projectSnapshotData(legacySnapshot);
    expect(p.ok && canonicalizeCompletedIntakeProjection(p.value)).toBe(canon(okState()));
  });
  it("round-trips: serialize(state) projects back to the state, with and without extras", () => {
    const state = okState({
      ...rawState(),
      basics: { ...rawState().basics!, destinationPlatform: "other", destinationPlatformOther: "Own site", format: "Video" },
      audienceAndGoals: { ...rawState().audienceAndGoals!, commercialGoal: "Grow" },
      styleAndConstraints: { ...rawState().styleAndConstraints!, constraints: "c", prohibitedContent: "p", knownCompetitors: ["X", "X"], userInstructions: "u" },
      researchAndSources: { includeMarketResearch: true, sourceLinks: ["https://a.example", "https://a.example"], sourceNotes: "n" },
    });
    for (const extras of [undefined, collectPreservedSnapshotExtras({ styleAndConstraints: { legacyNote: "keep" } })]) {
      const snap = serializeCompletedIntakeSnapshot(state, extras);
      const back = projectSnapshotData(JSON.parse(JSON.stringify(snap)));
      expect(back.ok && canonicalizeCompletedIntakeProjection(back.value)).toBe(canon(state));
    }
  });
  it("omits absent optionals like the legacy snapshot, keeps false and zero-length semantics, and drops an inactive other value", () => {
    const snap = serializeCompletedIntakeSnapshot(okState()) as Record<string, Record<string, unknown>>;
    expect(snap.basics).not.toHaveProperty("format");
    expect(snap.basics).not.toHaveProperty("destinationPlatformOther");
    expect(snap.audienceAndGoals).not.toHaveProperty("commercialGoal");
    expect(snap.styleAndConstraints).not.toHaveProperty("knownCompetitors");
    expect(snap.researchAndSources).toHaveProperty("includeMarketResearch", false);
    expect(Object.keys(snap)).toEqual(["basics", "audienceAndGoals", "styleAndConstraints", "researchAndSources"]);
  });
  it("is unreadable for a non-object, a missing section or a wrongly typed known field", () => {
    expect(projectSnapshotData(null).ok).toBe(false);
    expect(projectSnapshotData([]).ok).toBe(false);
    expect(projectSnapshotData({ ...legacySnapshot, basics: undefined }).ok).toBe(false);
    expect(projectSnapshotData({ ...legacySnapshot, basics: { ...legacySnapshot.basics, title: 5 } }).ok).toBe(false);
    expect(projectSnapshotData({ ...legacySnapshot, audienceAndGoals: { ...legacySnapshot.audienceAndGoals, learningOutcomes: "x" } }).ok).toBe(false);
  });
});

describe("unknown intake data preservation (C3)", () => {
  // CORRECTED for D1-D3 (UX-3C.5A.3.2F): the original assertions let the DRAFT contribute and win. The only provenance is now the previous snapshot.
  it("collects unknown nested keys from the previous snapshot ONLY (the draft is not an input), never top-level keys or known names", () => {
    const snapshot = {
      topLevelHistorical: "ignored",
      basics: { title: "Stale duplicate", extraHistorical: "h" },
      styleAndConstraints: { legacyNote: "from snapshot", nested: { deep: [1, 2, { x: true }] } },
      researchAndSources: { extraHistorical: 7 },
    };
    const extras = collectPreservedSnapshotExtras(snapshot);
    expect(extras.basics).toEqual({ extraHistorical: "h" });
    expect(extras.styleAndConstraints).toEqual({ legacyNote: "from snapshot", nested: { deep: [1, 2, { x: true }] } });
    expect(extras.researchAndSources).toEqual({ extraHistorical: 7 });
    expect(extras.audienceAndGoals).toEqual({});
    expect(JSON.stringify(extras)).not.toContain("topLevel");
    expect(JSON.stringify(extras)).not.toContain("Stale duplicate");
    expect(collectPreservedSnapshotExtras.length).toBe(1); // a draft cannot be passed
  });
  it("a missing or non-object previous snapshot yields no extras", () => {
    for (const none of [null, undefined, "x", 5, []]) {
      expect(collectPreservedSnapshotExtras(none)).toEqual({ basics: {}, audienceAndGoals: {}, styleAndConstraints: {}, researchAndSources: {} });
    }
  });
  it("does not copy malformed or unsafe unknown structures", () => {
    const deep = { a: { b: { c: { d: { e: { f: 1 } } } } } };
    const snapshot = {
      basics: { tooDeep: deep, huge: "x".repeat(10_001), nan: Number.NaN, fn: () => 1 },
      audienceAndGoals: JSON.parse('{"__proto__": {"polluted": true}, "ok": 1}'),
    };
    const extras = collectPreservedSnapshotExtras(snapshot);
    expect(extras.basics).toEqual({});
    expect(extras.audienceAndGoals).toEqual({ ok: 1 });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(isPreservableJson({ a: [1, "x", null, true] })).toBe(true);
    expect(isPreservableJson(undefined)).toBe(false);
    expect(isPreservableJson(new Date())).toBe(false);
  });
  it("does not mutate its inputs", () => {
    const snapshot = { styleAndConstraints: { legacyNote: { a: [1] } } };
    const before = JSON.stringify(snapshot);
    const extras = collectPreservedSnapshotExtras(snapshot);
    (extras.styleAndConstraints.legacyNote as { a: number[] }).a.push(2);
    expect(JSON.stringify(snapshot)).toBe(before);
  });
  it("preserves unknown top-level and nested keys in the persisted draft", () => {
    const existing = {
      topLevelUnknown: { keep: true },
      basics: { destinationPlatformOther: "Own site", extraBasics: 1 },
      styleAndConstraints: { teachingStyle: "Old", legacyNote: "keep", constraints: "to clear" },
    };
    const draft = buildPersistedIntakeDraft(existing, okState()) as Record<string, Record<string, unknown>>;
    expect(draft.topLevelUnknown).toEqual({ keep: true });
    expect(draft.basics).toEqual({ destinationPlatformOther: "Own site", extraBasics: 1 });
    expect(draft.styleAndConstraints).toEqual({ teachingStyle: "Hands-on", legacyNote: "keep" });
    expect(existing.styleAndConstraints.constraints).toBe("to clear");
  });
  it("deletes cleared optionals and replaces lists whole (no merge retains a cleared value)", () => {
    const existing = {
      audienceAndGoals: { audienceExpertiseLevel: "advanced", learningOutcomes: ["old1", "old2", "old3"], commercialGoal: "old" },
      styleAndConstraints: { teachingStyle: "Old", knownCompetitors: ["a", "b"], userInstructions: "old", prohibitedContent: "old" },
      researchAndSources: { includeMarketResearch: true, sourceLinks: ["https://old.example"], sourceNotes: "old" },
    };
    const draft = buildPersistedIntakeDraft(existing, okState()) as Record<string, Record<string, unknown>>;
    expect(draft.audienceAndGoals).toEqual({ audienceExpertiseLevel: "beginner", learningOutcomes: ["Build a REST API", "Test it"] });
    expect(draft.styleAndConstraints).toEqual({ teachingStyle: "Hands-on" });
    expect(draft.researchAndSources).toEqual({ includeMarketResearch: false, sourceLinks: ["https://example.com/a"] });
  });
  it("retains a stored destinationPlatformOther while the platform is not other, and writes it while it is", () => {
    const retained = buildPersistedIntakeDraft({ basics: { destinationPlatformOther: "Own site" } }, okState()) as Record<string, Record<string, unknown>>;
    expect(retained.basics!.destinationPlatformOther).toBe("Own site");
    const other = rawState();
    other.basics!.destinationPlatform = "other";
    other.basics!.destinationPlatformOther = "New site";
    const written = buildPersistedIntakeDraft({ basics: { destinationPlatformOther: "Own site" } }, okState(other)) as Record<string, Record<string, unknown>>;
    expect(written.basics!.destinationPlatformOther).toBe("New site");
  });
  it("never writes column-backed fields into the draft and does not introduce empty sections", () => {
    const draft = buildPersistedIntakeDraft(null, okState()) as Record<string, Record<string, unknown>>;
    expect(draft.basics).toBeUndefined();
    for (const column of ["title", "language", "estimatedLengthHours", "destinationPlatform", "format", "description"]) expect(draft.basics?.[column]).toBeUndefined();
    expect(draft.audienceAndGoals).not.toHaveProperty("targetAudience");
  });
  it("projects a persisted draft back to the state", () => {
    const state = okState();
    const live = projectLiveIntake(liveSource(state, buildPersistedIntakeDraft({ styleAndConstraints: { legacyNote: "x" } }, state)));
    expect(live.ok && canonicalizeCompletedIntakeProjection(live.value)).toBe(canon(state));
  });
});

describe("synchronization classification", () => {
  const live = projectLiveIntake(liveSource(okState()));
  const same = projectSnapshotData(serializeCompletedIntakeSnapshot(okState()));
  const other = projectSnapshotData(serializeCompletedIntakeSnapshot(okState(mutated("basics", "title", "Changed"))));
  it("covers all five states", () => {
    expect(INTAKE_SYNC_STATES).toEqual(["in_sync", "diverged", "no_snapshot", "snapshot_unreadable", "live_unreadable"]);
    expect(classifyIntakeSync(live, same)).toBe("in_sync");
    expect(classifyIntakeSync(live, other)).toBe("diverged");
    expect(classifyIntakeSync(live, null)).toBe("no_snapshot");
    expect(classifyIntakeSync(live, { ok: false })).toBe("snapshot_unreadable");
    expect(classifyIntakeSync({ ok: false }, same)).toBe("live_unreadable");
    expect(classifyIntakeSync({ ok: false }, null)).toBe("live_unreadable");
    expect(classifyIntakeSync({ ok: false }, { ok: false })).toBe("live_unreadable");
  });
  it("is not affected by unknown data on either side", () => {
    const withExtras = projectSnapshotData(serializeCompletedIntakeSnapshot(okState(), collectPreservedSnapshotExtras({ styleAndConstraints: { legacyNote: "x" } })));
    expect(classifyIntakeSync(live, withExtras)).toBe("in_sync");
  });
});

describe("response and metadata schemas", () => {
  const snapshot = { version: 2, createdAt: "2026-01-02T03:04:05.000Z" };
  it("accepts every discriminated metadata state and rejects invalid combinations", () => {
    const ok = [
      { syncState: "in_sync", revision: `v1.s.${HASH}`, snapshot },
      { syncState: "diverged", revision: `v1.s.${HASH}`, snapshot },
      { syncState: "no_snapshot", revision: `v1.-.${HASH}`, snapshot: null },
      { syncState: "snapshot_unreadable", revision: `v1.s.${HASH}`, snapshot },
      { syncState: "live_unreadable", revision: null, snapshot },
      { syncState: "live_unreadable", revision: null, snapshot: null },
    ];
    for (const m of ok) expect(courseIntakeMetaSchema.safeParse(m).success, JSON.stringify(m)).toBe(true);
    const bad = [
      { syncState: "in_sync", revision: null, snapshot },
      { syncState: "in_sync", revision: `v1.s.${HASH}`, snapshot: null },
      { syncState: "no_snapshot", revision: `v1.-.${HASH}`, snapshot },
      { syncState: "live_unreadable", revision: `v1.s.${HASH}`, snapshot },
      { syncState: "unknown", revision: "x", snapshot },
    ];
    for (const m of bad) expect(courseIntakeMetaSchema.safeParse(m).success, JSON.stringify(m)).toBe(false);
  });
  it("validates the save response and only allows in_sync metadata in it", () => {
    const course = {
      id: "c1", workspaceId: "w1", title: "T", status: "in_progress", language: "en", format: null, currentStage: null, description: null, targetAudience: null,
      estimatedLengthHours: null, destinationPlatform: null, intakeDraft: null, intakeCompletedAt: null, archivedAt: null,
      createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
    };
    const response = { outcome: "saved", course, intake: { syncState: "in_sync", revision: `v1.s.${HASH}`, snapshot } };
    expect(completedIntakeResponseSchema.safeParse(response).success).toBe(true);
    expect(completedIntakeResponseSchema.safeParse({ ...response, intake: { ...response.intake, syncState: "diverged" } }).success).toBe(false);
    expect(completedIntakeResponseSchema.safeParse({ ...response, outcome: "applied" }).success).toBe(false);
  });
});

// UX-3C.5A.3.2 F03 / F05 (PREPARED, NOT RUN by the implementer)
describe("request size and browser compatibility guards (F03, F05)", () => {
  it("F03: the schema imposes NO list count or per-item length limit (only the transport body limit bounds list payloads)", () => {
    const raw = rawState();
    (raw.audienceAndGoals as Record<string, unknown>).learningOutcomes = Array.from({ length: 5000 }, (_, i) => `Outcome ${i} ${"x".repeat(300)}`);
    (raw.researchAndSources as Record<string, unknown>).sourceLinks = Array.from({ length: 5000 }, (_, i) => `https://example.com/${i}`);
    expect(parseState(raw).success).toBe(true);
  });

  it("F03: scalar text limits are measured AFTER trimming, so surrounding whitespace is not counted (pinned existing behavior)", () => {
    const raw = rawState();
    (raw.basics as Record<string, unknown>).title = `${" ".repeat(1000)}${"t".repeat(200)}${" ".repeat(1000)}`;
    expect(parseState(raw).success).toBe(true);
    (raw.basics as Record<string, unknown>).title = "t".repeat(201);
    expect(parseState(raw).success).toBe(false);
  });

  it("F05: the browser-facing shared module has no Node-only dependency and does not export the SHA-256 revision builder", () => {
    const source = readFileSync(new URL("../src/schemas/completedIntake.ts", import.meta.url), "utf8")
      .split("\n")
      .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
      .join("\n");
    expect(source).not.toMatch(/node:|from\s+["']crypto["']|require\(|\bBuffer\b|\bprocess\b|createHash/);
    const indexSource = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
    expect(indexSource).not.toMatch(/computeCompletedIntakeRevision|sha256Hex|createHash/);
  });
});
