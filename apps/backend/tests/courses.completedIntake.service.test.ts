import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/lib/prisma", async () => {
  const fake = await import("./helpers/fake-prisma");
  return { prisma: fake.prisma };
});

const { resetFakeDb, db, prisma: fakePrisma } = await import("./helpers/fake-prisma");
const { saveCompletedIntake, getCourseDetailWithIntake } = await import("../src/modules/courses/courses.completedIntake.service");
const { observeIntake } = await import("../src/modules/courses/courses.intakeProjection");
const {
  buildPersistedIntakeDraft,
  canonicalizeCompletedIntakeProjection,
  completedIntakeRequestSchema,
  projectLiveIntake,
  projectSnapshotData,
  serializeCompletedIntakeSnapshot,
} = await import("@ai-course-builder/shared");
import type { CompletedIntakeState } from "@ai-course-builder/shared";

/**
 * UX-3C.5A.3 backend persistence tests (fake-prisma). PREPARED, NOT RUN by the implementer.
 * The fake has no row locks and no isolation, so nothing here proves PostgreSQL concurrency; it proves the decision logic, the write set, the response
 * construction, the error mapping and the statement ORDER (lock before reads). Concurrency is covered by courses.completedIntake.postgres.integration.test.ts.
 */

const WS = "ws-1";
const OTHER_WS = "ws-2";
const COURSE = "course-1";
const T0 = new Date("2026-01-01T00:00:00.000Z");
const COMPLETED_AT = new Date("2026-01-02T00:00:00.000Z");
const SNAP_AT = new Date("2026-01-02T00:00:00.000Z");

function baseState(): CompletedIntakeState {
  return completedIntakeRequestSchema.parse({
    baseRevision: `v1.-.${"a".repeat(64)}`,
    mode: "save",
    state: {
      basics: { title: "API Basics", language: "en", estimatedLengthHours: 4, destinationPlatform: "udemy", destinationPlatformOther: null, format: null, description: "Intro to APIs" },
      audienceAndGoals: { targetAudience: "Junior developers", audienceExpertiseLevel: "beginner", learningOutcomes: ["Build a REST API", "Test it", "Deploy it"], commercialGoal: "Grow" },
      styleAndConstraints: { teachingStyle: "Hands-on", constraints: "No jargon", prohibitedContent: null, knownCompetitors: ["Acme"], userInstructions: null },
      researchAndSources: { includeMarketResearch: false, sourceLinks: ["https://example.com/a"], sourceNotes: null },
    },
  }).state;
}
function withState(mutate: (s: CompletedIntakeState) => void): CompletedIntakeState {
  const s = JSON.parse(JSON.stringify(baseState())) as CompletedIntakeState;
  mutate(s);
  return completedIntakeRequestSchema.parse({ baseRevision: `v1.-.${"a".repeat(64)}`, mode: "save", state: s }).state;
}

interface SeedOptions {
  state?: CompletedIntakeState;
  /** Replaces the stored draft completely. */
  intakeDraft?: unknown;
  /** null = no snapshot; undefined = a snapshot serialized from `state`. */
  snapshotData?: unknown;
  completed?: boolean;
  archived?: boolean;
  columns?: Record<string, unknown>;
}
function seed(o: SeedOptions = {}) {
  const state = o.state ?? baseState();
  const course = {
    id: COURSE,
    workspaceId: WS,
    title: state.basics.title,
    status: o.archived ? "ARCHIVED" : "IN_PROGRESS",
    language: state.basics.language,
    format: state.basics.format,
    currentStage: null,
    description: state.basics.description,
    targetAudience: state.audienceAndGoals.targetAudience,
    estimatedLengthHours: state.basics.estimatedLengthHours,
    destinationPlatform: state.basics.destinationPlatform,
    intakeDraft: o.intakeDraft !== undefined ? o.intakeDraft : buildPersistedIntakeDraft(null, state),
    intakeCompletedAt: o.completed === false ? null : COMPLETED_AT,
    approvedStrategyVersionId: "strategy-x",
    approvedOutlineVersionId: "outline-x",
    archivedAt: o.archived ? new Date("2026-01-03T00:00:00.000Z") : null,
    createdAt: T0,
    updatedAt: T0,
    ...(o.columns ?? {}),
  };
  db.courses.push(course as never);
  if (o.snapshotData !== null) {
    db.courseBriefVersions.push({
      id: "snap-1",
      courseId: COURSE,
      version: 1,
      dataJson: o.snapshotData !== undefined ? o.snapshotData : serializeCompletedIntakeSnapshot(state),
      submittedAt: SNAP_AT,
    } as never);
  }
  return course;
}
const row = () => db.courses.find((c) => c.id === COURSE)!;
const snapshots = () => db.courseBriefVersions.filter((v) => v.courseId === COURSE).sort((a, b) => a.version - b.version);
function currentRevision(): string {
  const latest = [...snapshots()].reverse()[0] ?? null;
  const observed = observeIntake(row() as never, latest as never);
  if (observed.revision === null) throw new Error("test fixture has unreadable live data");
  return observed.revision;
}
function tokenWithOtherHash(): string {
  return currentRevision().replace(/\.[0-9a-f]{64}$/, `.${"b".repeat(64)}`);
}
const req = (baseRevision: string, mode: "save" | "reconcile", state: CompletedIntakeState) => completedIntakeRequestSchema.parse({ baseRevision, mode, state });
const save = (baseRevision: string, state: CompletedIntakeState, mode: "save" | "reconcile" = "save") =>
  saveCompletedIntake({ workspaceId: WS, courseId: COURSE, request: req(baseRevision, mode, state) });
const dbImage = () => JSON.stringify(structuredClone(db));
const canon = (s: CompletedIntakeState) => canonicalizeCompletedIntakeProjection(s);
const coded = (status: number, errorCode: string) => ({ status, errorCode });

beforeEach(() => resetFakeDb());
afterEach(() => vi.restoreAllMocks());

describe("completed intake save: ordinary saves", () => {
  it("meaningful save: persists the change, creates exactly one new snapshot and returns the authoritative result", async () => {
    seed();
    const next = withState((s) => {
      s.basics.title = "API Basics 2";
    });
    const before = currentRevision();
    const res = await save(before, next);

    expect(res.outcome).toBe("saved");
    expect(res.course.title).toBe("API Basics 2");
    expect(res.course).not.toHaveProperty("intake");
    expect(row().title).toBe("API Basics 2");
    expect(snapshots()).toHaveLength(2);
    const created = snapshots()[1]!;
    expect(created.version).toBe(2);
    expect(created.id).not.toBe("snap-1");
    expect(res.intake).toEqual({
      syncState: "in_sync",
      revision: currentRevision(),
      snapshot: { version: 2, createdAt: created.submittedAt.toISOString() },
    });
    expect(res.intake.revision).toMatch(new RegExp(`^v1\\.${created.id}\\.[0-9a-f]{64}$`));
    const projected = projectSnapshotData(created.dataJson);
    expect(projected.ok && canonicalizeCompletedIntakeProjection(projected.value)).toBe(canon(next));
  });

  it("preserves intakeCompletedAt, the lifecycle status and the approved pointers", async () => {
    seed();
    await save(currentRevision(), withState((s) => void (s.basics.estimatedLengthHours = 10)));
    expect(row().intakeCompletedAt?.toISOString()).toBe(COMPLETED_AT.toISOString());
    expect(row().status).toBe("IN_PROGRESS");
    expect(row().approvedStrategyVersionId).toBe("strategy-x");
    expect(row().approvedOutlineVersionId).toBe("outline-x");
    expect(row().archivedAt).toBeNull();
  });

  it("ordinary no-op: writes nothing, creates no snapshot, keeps every timestamp and returns unchanged", async () => {
    seed();
    const before = dbImage();
    const rev = currentRevision();
    const res = await save(rev, baseState());
    expect(res.outcome).toBe("unchanged");
    expect(res.intake.revision).toBe(rev);
    expect(res.intake.snapshot).toEqual({ version: 1, createdAt: SNAP_AT.toISOString() });
    expect(dbImage()).toBe(before);
    expect(row().updatedAt.toISOString()).toBe(T0.toISOString());
  });

  it("normalization-equivalent no-op: stored boundary whitespace and empty lists/text are not a change and are not rewritten", async () => {
    seed({
      columns: { title: "  API Basics  ", description: " Intro to APIs " },
      intakeDraft: {
        ...buildPersistedIntakeDraft(null, baseState()),
        styleAndConstraints: { teachingStyle: " Hands-on ", constraints: "No jargon", prohibitedContent: "", knownCompetitors: ["Acme"], userInstructions: null },
      },
    });
    const before = dbImage();
    const res = await save(currentRevision(), baseState());
    expect(res.outcome).toBe("unchanged");
    expect(dbImage()).toBe(before);
    expect(row().title).toBe("  API Basics  ");
  });

  it("explicit optional clearing removes the draft keys and omits them from the new snapshot", async () => {
    seed();
    const next = withState((s) => {
      s.audienceAndGoals.commercialGoal = null;
      s.styleAndConstraints.constraints = null;
      s.styleAndConstraints.knownCompetitors = [];
    });
    const res = await save(currentRevision(), next);
    expect(res.outcome).toBe("saved");
    const draft = row().intakeDraft as Record<string, Record<string, unknown>>;
    expect(draft.audienceAndGoals).not.toHaveProperty("commercialGoal");
    expect(draft.styleAndConstraints).not.toHaveProperty("constraints");
    expect(draft.styleAndConstraints).not.toHaveProperty("knownCompetitors");
    const snap = snapshots()[1]!.dataJson as Record<string, Record<string, unknown>>;
    expect(snap.audienceAndGoals).not.toHaveProperty("commercialGoal");
    expect(snap.styleAndConstraints).not.toHaveProperty("constraints");
    expect(snap.styleAndConstraints).not.toHaveProperty("knownCompetitors");
  });

  it("array replacement replaces the whole list in order (no merge, duplicates kept)", async () => {
    seed();
    const next = withState((s) => {
      s.audienceAndGoals.learningOutcomes = ["Z", "A", "A"];
      s.researchAndSources.sourceLinks = ["https://example.com/b", "https://example.com/b"];
    });
    await save(currentRevision(), next);
    const draft = row().intakeDraft as Record<string, Record<string, unknown>>;
    expect(draft.audienceAndGoals!.learningOutcomes).toEqual(["Z", "A", "A"]);
    expect(draft.researchAndSources!.sourceLinks).toEqual(["https://example.com/b", "https://example.com/b"]);
  });

  it("keeps false (does not turn it into null) and can set true/null explicitly", async () => {
    seed();
    expect(((row().intakeDraft as Record<string, Record<string, unknown>>).researchAndSources!).includeMarketResearch).toBe(false);
    await save(currentRevision(), withState((s) => void (s.researchAndSources.includeMarketResearch = null)));
    expect((row().intakeDraft as Record<string, Record<string, unknown>>).researchAndSources).not.toHaveProperty("includeMarketResearch");
    await save(currentRevision(), withState((s) => void (s.researchAndSources.includeMarketResearch = false)));
    expect(((row().intakeDraft as Record<string, Record<string, unknown>>).researchAndSources!).includeMarketResearch).toBe(false);
  });

  it("snapshot version allocation takes the latest version + 1 even when versions have gaps", async () => {
    seed();
    db.courseBriefVersions.push({ id: "snap-5", courseId: COURSE, version: 5, dataJson: serializeCompletedIntakeSnapshot(baseState()), submittedAt: SNAP_AT } as never);
    const res = await save(currentRevision(), withState((s) => void (s.basics.title = "Gap")));
    expect(res.intake.snapshot.version).toBe(6);
  });
});

describe("completed intake save: unknown data preservation and conditional platform value", () => {
  // CORRECTED for D1-D3 (UX-3C.5A.3.2F): previously titled "...carries nested ones (not top-level) into the new snapshot" and asserted legacyNote WAS in the new
  // snapshot. A draft-only unknown nested key is now preserved in the draft ONLY; only a field of a readable previous snapshot is carried forward.
  it("preserves unknown top-level and nested draft keys in the draft; promotes NEITHER into the new snapshot (draft-only provenance)", async () => {
    seed({
      intakeDraft: {
        ...buildPersistedIntakeDraft(null, baseState()),
        legacyTop: { a: 1 },
        styleAndConstraints: { ...(buildPersistedIntakeDraft(null, baseState()).styleAndConstraints as object), legacyNote: "keep" },
      },
    });
    await save(currentRevision(), withState((s) => void (s.basics.title = "Changed")));
    const draft = row().intakeDraft as Record<string, Record<string, unknown>>;
    expect(draft.legacyTop).toEqual({ a: 1 });
    expect(draft.styleAndConstraints!.legacyNote).toBe("keep");
    const snap = snapshots()[1]!.dataJson as Record<string, Record<string, unknown>>;
    expect(Object.keys(snap)).toEqual(["basics", "audienceAndGoals", "styleAndConstraints", "researchAndSources"]);
    expect(snap.styleAndConstraints).not.toHaveProperty("legacyNote");
  });

  it("carries unknown compatible fields of the latest structured snapshot into the NEW snapshot and never mutates the historical row", async () => {
    const historical = { ...serializeCompletedIntakeSnapshot(baseState()) } as Record<string, Record<string, unknown>>;
    historical.basics = { ...historical.basics, historicalExtra: "keep" };
    seed({ snapshotData: historical });
    const before = structuredClone(snapshots()[0]);
    await save(currentRevision(), withState((s) => void (s.basics.title = "Changed")));
    expect((snapshots()[1]!.dataJson as Record<string, Record<string, unknown>>).basics!.historicalExtra).toBe("keep");
    expect(snapshots()[0]).toEqual(before);
  });

  it("does not copy a malformed/oversized unknown structure into the new snapshot but keeps it in the draft", async () => {
    const deep = { a: { b: { c: { d: { e: { f: 1 } } } } } };
    seed({
      intakeDraft: {
        ...buildPersistedIntakeDraft(null, baseState()),
        researchAndSources: { ...(buildPersistedIntakeDraft(null, baseState()).researchAndSources as object), tooDeep: deep },
      },
    });
    await save(currentRevision(), withState((s) => void (s.basics.title = "Changed")));
    expect((row().intakeDraft as Record<string, Record<string, unknown>>).researchAndSources!.tooDeep).toEqual(deep);
    expect((snapshots()[1]!.dataJson as Record<string, Record<string, unknown>>).researchAndSources).not.toHaveProperty("tooDeep");
  });

  it("never lets a stale draft duplicate of a column-backed field shadow the authoritative value", async () => {
    seed({
      intakeDraft: { ...buildPersistedIntakeDraft(null, baseState()), basics: { title: "Stale duplicate", destinationPlatformOther: "Own site" } },
    });
    await save(currentRevision(), withState((s) => void (s.basics.title = "Fresh")));
    const snap = snapshots()[1]!.dataJson as Record<string, Record<string, unknown>>;
    expect(snap.basics!.title).toBe("Fresh");
    expect(row().title).toBe("Fresh");
  });

  it("retains an inactive destinationPlatformOther in the draft but excludes it from the new snapshot; writes it when the platform becomes other", async () => {
    seed({ intakeDraft: { ...buildPersistedIntakeDraft(null, baseState()), basics: { destinationPlatformOther: "Own site" } } });
    await save(currentRevision(), withState((s) => void (s.basics.title = "Changed")));
    expect((row().intakeDraft as Record<string, Record<string, unknown>>).basics!.destinationPlatformOther).toBe("Own site");
    expect((snapshots()[1]!.dataJson as Record<string, Record<string, unknown>>).basics).not.toHaveProperty("destinationPlatformOther");

    const other = withState((s) => {
      s.basics.destinationPlatform = "other";
      s.basics.destinationPlatformOther = "New site";
    });
    const res = await save(currentRevision(), other);
    expect(res.outcome).toBe("saved");
    expect((row().intakeDraft as Record<string, Record<string, unknown>>).basics!.destinationPlatformOther).toBe("New site");
    expect((snapshots()[2]!.dataJson as Record<string, Record<string, unknown>>).basics!.destinationPlatformOther).toBe("New site");
    expect(row().destinationPlatform).toBe("other");
  });
});

describe("completed intake save: revision precondition and ambiguous acknowledgement (C4, C6)", () => {
  it("stale save with a different candidate -> 409 INTAKE_REVISION_CONFLICT and no writes", async () => {
    seed();
    const before = dbImage();
    await expect(save(tokenWithOtherHash(), withState((s) => void (s.basics.title = "Nope")))).rejects.toMatchObject(coded(409, "INTAKE_REVISION_CONFLICT"));
    expect(dbImage()).toBe(before);
  });

  it("stale-equal ordinary save (ambiguous acknowledgement retry) -> unchanged, no second snapshot", async () => {
    seed();
    const oldRevision = currentRevision();
    const next = withState((s) => void (s.basics.title = "Applied once"));
    const first = await save(oldRevision, next);
    expect(first.outcome).toBe("saved");
    const retry = await save(oldRevision, next);
    expect(retry.outcome).toBe("unchanged");
    expect(retry.intake.revision).toBe(first.intake.revision);
    expect(snapshots()).toHaveLength(2);
  });

  it("a stale recognized token is NOT accepted as unchanged when the course is not in sync", async () => {
    seed();
    const stale = tokenWithOtherHash();
    row().title = "Diverged live title";
    const live = withState((s) => void (s.basics.title = "Diverged live title"));
    await expect(save(stale, live)).rejects.toMatchObject(coded(409, "INTAKE_REVISION_CONFLICT"));
  });

  it("a structurally valid unsupported revision never takes the stale-equal path, even with an equal candidate", async () => {
    seed();
    const before = dbImage();
    for (const token of [`v2.snap-1.${"c".repeat(64)}`, `v01.snap-1.${"c".repeat(64)}`]) {
      await expect(save(token, baseState())).rejects.toMatchObject(coded(409, "INTAKE_REVISION_CONFLICT"));
      await expect(save(token, baseState(), "reconcile")).rejects.toMatchObject(coded(409, "INTAKE_REVISION_CONFLICT"));
    }
    expect(dbImage()).toBe(before);
  });

  it("the unsupported-version check follows the lifecycle checks (an archived course reports COURSE_ARCHIVED first)", async () => {
    seed({ archived: true });
    await expect(save(`v2.snap-1.${"c".repeat(64)}`, baseState())).rejects.toMatchObject(coded(409, "COURSE_ARCHIVED"));
  });
});

describe("completed intake: explicit reconciliation", () => {
  function diverge(title = "Live edit") {
    row().title = title;
  }

  it("candidate equal to the LIVE values: creates a new snapshot, preserves intakeCompletedAt and does not rewrite unchanged columns", async () => {
    seed();
    diverge();
    const live = withState((s) => void (s.basics.title = "Live edit"));
    const before = row().updatedAt.getTime();
    const res = await save(currentRevision(), live, "reconcile");
    expect(res.outcome).toBe("reconciled");
    expect(res.intake.syncState).toBe("in_sync");
    expect(snapshots()).toHaveLength(2);
    expect(snapshots()[1]!.id).not.toBe("snap-1");
    expect(row().title).toBe("Live edit");
    expect(row().updatedAt.getTime()).toBe(before);
    expect(row().intakeCompletedAt?.toISOString()).toBe(COMPLETED_AT.toISOString());
  });

  it("candidate equal to the LATEST snapshot values: restores them and still creates a NEW snapshot (never reuses the old identity)", async () => {
    seed();
    diverge();
    const res = await save(currentRevision(), baseState(), "reconcile");
    expect(res.outcome).toBe("reconciled");
    expect(row().title).toBe("API Basics");
    expect(snapshots()).toHaveLength(2);
    expect(snapshots()[1]!.id).not.toBe("snap-1");
    expect(res.intake.revision).toBe(currentRevision());
  });

  it("candidate equal to an OLDER snapshot: restores it, creates a new snapshot and leaves every historical row untouched", async () => {
    const older = withState((s) => void (s.basics.title = "Older"));
    seed({ state: older });
    const newer = withState((s) => void (s.basics.title = "Newer"));
    db.courseBriefVersions.push({ id: "snap-2", courseId: COURSE, version: 2, dataJson: serializeCompletedIntakeSnapshot(newer), submittedAt: SNAP_AT } as never);
    row().title = "Live C";
    const historicalBefore = structuredClone(snapshots());
    const res = await save(currentRevision(), older, "reconcile");
    expect(res.outcome).toBe("reconciled");
    expect(res.intake.snapshot.version).toBe(3);
    expect(row().title).toBe("Older");
    expect(snapshots().slice(0, 2)).toEqual(historicalBefore);
  });

  it("missing snapshot: ordinary save needs reconciliation; reconcile creates snapshot version 1", async () => {
    seed({ snapshotData: null });
    expect(currentRevision()).toMatch(new RegExp(`^v1\\.-\\.[0-9a-f]{64}$`));
    await expect(save(currentRevision(), withState((s) => void (s.basics.title = "X")))).rejects.toMatchObject(coded(409, "INTAKE_RECONCILIATION_REQUIRED"));
    expect(snapshots()).toHaveLength(0);
    const res = await save(currentRevision(), baseState(), "reconcile");
    expect(res.outcome).toBe("reconciled");
    expect(res.intake.snapshot.version).toBe(1);
    expect(snapshots()).toHaveLength(1);
  });

  it("unreadable snapshot: ordinary save needs reconciliation; reconcile creates a new snapshot and leaves the unreadable one untouched", async () => {
    seed({ snapshotData: { garbage: true } });
    await expect(save(currentRevision(), baseState())).rejects.toMatchObject(coded(409, "INTAKE_RECONCILIATION_REQUIRED"));
    const res = await save(currentRevision(), baseState(), "reconcile");
    expect(res.outcome).toBe("reconciled");
    expect(res.intake.snapshot.version).toBe(2);
    expect(snapshots()[0]!.dataJson).toEqual({ garbage: true });
  });

  it("diverged: ordinary save -> 409 INTAKE_RECONCILIATION_REQUIRED with no writes", async () => {
    seed();
    diverge();
    const before = dbImage();
    await expect(save(currentRevision(), baseState())).rejects.toMatchObject(coded(409, "INTAKE_RECONCILIATION_REQUIRED"));
    expect(dbImage()).toBe(before);
  });

  it("reconcile while in sync -> 409 INTAKE_NOT_DIVERGED with no writes", async () => {
    seed();
    const before = dbImage();
    await expect(save(currentRevision(), baseState(), "reconcile")).rejects.toMatchObject(coded(409, "INTAKE_NOT_DIVERGED"));
    expect(dbImage()).toBe(before);
  });

  it("stale reconciliation is always rejected - equality never bypasses the precondition", async () => {
    seed();
    diverge();
    const live = withState((s) => void (s.basics.title = "Live edit"));
    const before = dbImage();
    await expect(save(tokenWithOtherHash(), live, "reconcile")).rejects.toMatchObject(coded(409, "INTAKE_REVISION_CONFLICT"));
    expect(dbImage()).toBe(before);
  });

  it("after a successful reconciliation a repeated (stale) reconciliation is rejected and creates no duplicate snapshot", async () => {
    seed();
    diverge();
    const staleRevision = currentRevision();
    const live = withState((s) => void (s.basics.title = "Live edit"));
    await save(staleRevision, live, "reconcile");
    await expect(save(staleRevision, live, "reconcile")).rejects.toMatchObject(coded(409, "INTAKE_REVISION_CONFLICT"));
    expect(snapshots()).toHaveLength(2);
  });
});

describe("completed intake: lifecycle and malformed data", () => {
  it.each([
    ["archived", { archived: true }, 409, "COURSE_ARCHIVED"],
    ["incomplete", { completed: false }, 409, "INTAKE_NOT_COMPLETED"],
  ])("%s course -> %s", async (_name, opts, status, code) => {
    seed(opts as SeedOptions);
    const before = dbImage();
    await expect(save(`v1.snap-1.${"a".repeat(64)}`, baseState())).rejects.toMatchObject(coded(status as number, code as string));
    expect(dbImage()).toBe(before);
  });

  it("another workspace's course and a missing course are 404", async () => {
    seed();
    await expect(saveCompletedIntake({ workspaceId: OTHER_WS, courseId: COURSE, request: req(`v1.-.${"a".repeat(64)}`, "save", baseState()) })).rejects.toMatchObject({ status: 404 });
    await expect(saveCompletedIntake({ workspaceId: WS, courseId: "missing", request: req(`v1.-.${"a".repeat(64)}`, "save", baseState()) })).rejects.toMatchObject({ status: 404 });
  });

  it.each([
    ["learningOutcomes is not a list", { audienceAndGoals: { audienceExpertiseLevel: "beginner", learningOutcomes: "oops" } }],
    ["draft is an array", [1, 2]],
    ["includeMarketResearch is a string", { researchAndSources: { includeMarketResearch: "yes" } }],
  ])("malformed live data (%s) -> 409 INTAKE_LIVE_DATA_MALFORMED in both modes, nothing repaired", async (_name, draft) => {
    seed({ intakeDraft: draft });
    const before = dbImage();
    for (const mode of ["save", "reconcile"] as const) {
      await expect(save(`v1.snap-1.${"a".repeat(64)}`, baseState(), mode)).rejects.toMatchObject(coded(409, "INTAKE_LIVE_DATA_MALFORMED"));
    }
    expect(dbImage()).toBe(before);
  });

  it("malformed live data is reported as an error before any revision comparison (even an unsupported token)", async () => {
    seed({ intakeDraft: [1] });
    await expect(save(`v2.snap-1.${"a".repeat(64)}`, baseState())).rejects.toMatchObject(coded(409, "INTAKE_LIVE_DATA_MALFORMED"));
  });
});

describe("completed intake: transaction, response construction and error mapping", () => {
  it("rolls back the snapshot when a later write fails", async () => {
    seed();
    const before = dbImage();
    vi.spyOn(fakePrisma.course, "update").mockRejectedValueOnce(new Error("boom"));
    await expect(save(currentRevision(), withState((s) => void (s.basics.title = "X")))).rejects.toThrow("boom");
    expect(dbImage()).toBe(before);
  });

  it("rolls back when the persisted rows do not project back to the intended state", async () => {
    seed();
    const before = dbImage();
    const original = fakePrisma.course.update;
    vi.spyOn(fakePrisma.course, "update").mockImplementationOnce(async (args) => ({ ...(await original(args)), title: "WRONG" }));
    await expect(save(currentRevision(), withState((s) => void (s.basics.title = "Right")))).rejects.toThrow(/verification failed/);
    expect(dbImage()).toBe(before);
  });

  it("maps ONLY the (courseId, version) snapshot uniqueness conflict to INTAKE_REVISION_CONFLICT", async () => {
    seed();
    const err = (target: unknown) => Object.assign(new Error("Unique constraint failed"), { name: "PrismaClientKnownRequestError", code: "P2002", meta: { target } });
    vi.spyOn(fakePrisma.courseBriefVersion, "create").mockRejectedValueOnce(err(["courseId", "version"]));
    await expect(save(currentRevision(), withState((s) => void (s.basics.title = "X")))).rejects.toMatchObject(coded(409, "INTAKE_REVISION_CONFLICT"));

    const unrelated = err(["email"]);
    vi.spyOn(fakePrisma.courseBriefVersion, "create").mockRejectedValueOnce(unrelated);
    await expect(save(currentRevision(), withState((s) => void (s.basics.title = "X")))).rejects.toBe(unrelated);
  });

  it("maps ONLY a PostgreSQL lock timeout (55P03) to 503 INTAKE_BUSY", async () => {
    seed();
    const lockTimeout = Object.assign(new Error("Raw query failed. Code: `55P03`. Message: `canceling statement due to lock timeout`"), {
      name: "PrismaClientKnownRequestError",
      code: "P2010",
      meta: { code: "55P03", message: "canceling statement due to lock timeout" },
    });
    vi.spyOn(fakePrisma, "$queryRaw").mockRejectedValueOnce(lockTimeout);
    await expect(save(currentRevision(), baseState())).rejects.toMatchObject(coded(503, "INTAKE_BUSY"));

    const txTimeout = Object.assign(new Error("Transaction already closed"), { name: "PrismaClientKnownRequestError", code: "P2028" });
    vi.spyOn(fakePrisma, "$queryRaw").mockRejectedValueOnce(txTimeout);
    await expect(save(currentRevision(), baseState())).rejects.toBe(txTimeout);
    const deadlock = Object.assign(new Error("deadlock detected"), { name: "PrismaClientKnownRequestError", code: "P2034" });
    vi.spyOn(fakePrisma, "$queryRaw").mockRejectedValueOnce(deadlock);
    await expect(save(currentRevision(), baseState())).rejects.toBe(deadlock);
  });

  it("does not leak SQL or driver text through a coded error", async () => {
    seed();
    const lockTimeout = Object.assign(new Error("SELECT id FROM \"Course\" ... postgresql://user:pw@host"), { name: "PrismaClientKnownRequestError", code: "P2010", meta: { code: "55P03" } });
    vi.spyOn(fakePrisma, "$queryRaw").mockRejectedValueOnce(lockTimeout);
    const e = await save(currentRevision(), baseState()).catch((x: unknown) => x as Error);
    expect(e.message).not.toMatch(/SELECT|postgresql|pw@/);
  });

  it("takes the Course lock (set_config then FOR NO KEY UPDATE, parameterized) BEFORE reading the course or the snapshot", async () => {
    seed();
    const raw = vi.spyOn(fakePrisma, "$queryRaw");
    const courseRead = vi.spyOn(fakePrisma.course, "findFirst");
    const snapshotRead = vi.spyOn(fakePrisma.courseBriefVersion, "findFirst");
    await save(currentRevision(), baseState());
    expect(raw).toHaveBeenCalledTimes(2);
    const [first, second] = raw.mock.calls.map((c) => ({ text: (c[0] as unknown as TemplateStringsArray).join("?"), values: c.slice(1) }));
    expect(first!.text).toMatch(/set_config\('lock_timeout', \?, true\)/);
    expect(first!.values).toEqual(["3000ms"]);
    expect(second!.text).toMatch(/FOR NO KEY UPDATE/);
    expect(second!.text).not.toMatch(/FOR UPDATE/);
    expect(second!.values).toEqual([COURSE, WS]);
    const lockOrder = raw.mock.invocationCallOrder[1]!;
    expect(courseRead.mock.invocationCallOrder[0]!).toBeGreaterThan(lockOrder);
    expect(snapshotRead.mock.invocationCallOrder[0]!).toBeGreaterThan(lockOrder);
  });

  it("uses the shared transaction options (maxWait 5000, timeout 10000)", async () => {
    seed();
    const tx = vi.spyOn(fakePrisma, "$transaction");
    await save(currentRevision(), baseState());
    expect(tx.mock.calls[0]![1]).toEqual({ maxWait: 5000, timeout: 10000 });
  });

  it("issues no financial, job, credit or provider statement", async () => {
    seed();
    const names = ["generationQuote", "generationJob", "workspaceCreditBalance", "creditLedgerEntry", "providerExecutionAttempt"] as const;
    const models = names.map((n) => (fakePrisma as unknown as Record<string, Record<string, unknown> | undefined>)[n]).filter((m): m is Record<string, unknown> => m !== undefined);
    const spies = models.flatMap((model) => Object.keys(model).filter((k) => typeof model[k] === "function").map((k) => vi.spyOn(model as never, k as never)));
    await save(currentRevision(), withState((s) => void (s.basics.title = "Money-free")));
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });

  it("returns the result of THIS transaction even when another writer commits immediately after (no post-commit re-read)", async () => {
    seed();
    const next = withState((s) => void (s.basics.title = "A's state"));
    const res = await saveCompletedIntake({
      workspaceId: WS,
      courseId: COURSE,
      request: req(currentRevision(), "save", next),
      hooks: {
        afterCommit: async () => {
          // "Writer B" commits right after A: a plain column change plus a newer snapshot.
          row().title = "B's state";
          db.courseBriefVersions.push({ id: "snap-b", courseId: COURSE, version: 3, dataJson: serializeCompletedIntakeSnapshot(baseState()), submittedAt: SNAP_AT } as never);
        },
      },
    });
    expect(res.outcome).toBe("saved");
    expect(res.course.title).toBe("A's state");
    expect(res.intake.snapshot.version).toBe(2);
    expect(res.intake.revision).toMatch(new RegExp(`^v1\\.${snapshots()[1]!.id}\\.`));
    expect(row().title).toBe("B's state");
  });

  it("validates against a writer that committed before the lock was requested (stale -> conflict)", async () => {
    seed();
    const revisionA = currentRevision(); // the stale revision the caller loaded
    // Writer B COMMITS before A's transaction exists. The fake $transaction snapshots the WHOLE database on entry and restores that snapshot when the
    // callback throws, so a write made INSIDE the callback (e.g. from the beforeLock hook) would be rolled back together with A's rejected request.
    // The fake cannot model an independent commit that lands while another transaction is open; real PostgreSQL does (see the PG suite, test 18.1).
    // B's committed state therefore has to be established BEFORE A's transaction opens, which is still strictly before A requests its lock.
    row().title = "B";
    db.courseBriefVersions.push({ id: "snap-b", courseId: COURSE, version: 2, dataJson: serializeCompletedIntakeSnapshot(withState((s) => void (s.basics.title = "B"))), submittedAt: SNAP_AT } as never);
    const transactionSpy = vi.spyOn(fakePrisma, "$transaction");
    let titleSeenWhenLockWasRequested: string | undefined;
    const res = saveCompletedIntake({
      workspaceId: WS,
      courseId: COURSE,
      request: req(revisionA, "save", withState((s) => void (s.basics.title = "A"))),
      hooks: {
        beforeLock: async () => {
          titleSeenWhenLockWasRequested = row().title; // observation only: no mutation inside the transaction
        },
      },
    });
    await expect(res).rejects.toMatchObject(coded(409, "INTAKE_REVISION_CONFLICT"));
    expect(titleSeenWhenLockWasRequested).toBe("B"); // B was already committed when A reached its lock
    expect(row().title).toBe("B");
    expect(snapshots().map((s) => s.id)).toEqual(["snap-1", "snap-b"]); // the rejected request created no snapshot
    expect(transactionSpy).toHaveBeenCalledTimes(1); // no automatic retry
  });
});

describe("course detail intake metadata (GET)", () => {
  it("completed + in sync", async () => {
    seed();
    const detail = await getCourseDetailWithIntake(WS, COURSE);
    expect(detail.intake).toEqual({ syncState: "in_sync", revision: currentRevision(), snapshot: { version: 1, createdAt: SNAP_AT.toISOString() } });
    expect(detail.title).toBe("API Basics");
  });
  it("incomplete course: intake is null and every other field is preserved", async () => {
    seed({ completed: false, snapshotData: null });
    const detail = await getCourseDetailWithIntake(WS, COURSE);
    expect(detail.intake).toBeNull();
    expect(detail.intakeCompletedAt).toBeNull();
    expect(detail).toHaveProperty("intakeDraft");
    expect(detail).toHaveProperty("workspaceId", WS);
  });
  it("diverged / no_snapshot / snapshot_unreadable / live_unreadable", async () => {
    seed();
    row().title = "Live edit";
    expect((await getCourseDetailWithIntake(WS, COURSE)).intake).toMatchObject({ syncState: "diverged" });
    resetFakeDb();
    seed({ snapshotData: null });
    expect((await getCourseDetailWithIntake(WS, COURSE)).intake).toMatchObject({ syncState: "no_snapshot", snapshot: null });
    resetFakeDb();
    seed({ snapshotData: { garbage: 1 } });
    expect((await getCourseDetailWithIntake(WS, COURSE)).intake).toMatchObject({ syncState: "snapshot_unreadable", snapshot: { version: 1 } });
    resetFakeDb();
    seed({ intakeDraft: "not an object" });
    const detail = await getCourseDetailWithIntake(WS, COURSE);
    expect(detail.intake).toEqual({ syncState: "live_unreadable", revision: null, snapshot: { version: 1, createdAt: SNAP_AT.toISOString() } });
    expect(detail.title).toBe("API Basics");
    expect(detail.intakeDraft).toBe("not an object");
  });
  it("reads the Course and the snapshot inside ONE REPEATABLE READ transaction without taking a row lock", async () => {
    seed();
    const tx = vi.spyOn(fakePrisma, "$transaction");
    const raw = vi.spyOn(fakePrisma, "$queryRaw");
    await getCourseDetailWithIntake(WS, COURSE);
    expect(tx).toHaveBeenCalledTimes(1);
    expect(tx.mock.calls[0]![1]).toMatchObject({ isolationLevel: "RepeatableRead" });
    expect(raw).not.toHaveBeenCalled();
  });
  it("404 for another workspace's course", async () => {
    seed();
    await expect(getCourseDetailWithIntake(OTHER_WS, COURSE)).rejects.toMatchObject({ status: 404 });
  });
  it("live projection of the seeded fixture is readable and in sync (fixture sanity)", () => {
    seed();
    const live = projectLiveIntake(row() as never);
    expect(live.ok && canonicalizeCompletedIntakeProjection(live.value)).toBe(canon(baseState()));
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// UX-3C.5A.3.2 F01: explicit unknown intakeDraft key policy. PREPARED, NOT RUN by the implementer.
//   preserve unknown top-level + nested draft keys unchanged; replace known fields from the normalized candidate; never deep-merge;
//   unknown keys never enter the projection, the revision hash, a snapshot's top level or the editable state.
// ---------------------------------------------------------------------------------------------------------------------
describe("completed intake: unknown intakeDraft key policy (F01)", () => {
  const draftOf = () => row().intakeDraft as Record<string, unknown>;
  const withUnknown = (extra: Record<string, unknown>, nested?: Record<string, Record<string, unknown>>) => {
    const base = buildPersistedIntakeDraft(null, baseState());
    const merged: Record<string, unknown> = { ...base, ...extra };
    for (const [section, add] of Object.entries(nested ?? {})) merged[section] = { ...(base[section] as object), ...add };
    return merged;
  };

  it.each([
    ["scalar", "legacyScalar", "keep-me"],
    ["object", "legacyObject", { a: 1, b: { c: [1, 2] } }],
    ["array", "legacyArray", [3, { x: "y" }, "z"]],
  ] as const)("unknown top-level %s: preserved unchanged in the draft, never promoted to the snapshot top level", async (_label, key, value) => {
    seed({ intakeDraft: withUnknown({ [key]: value }) });
    const res = await save(currentRevision(), withState((s) => void (s.basics.title = "Changed")));
    expect(res.outcome).toBe("saved");
    expect(draftOf()[key]).toEqual(value);
    const snap = snapshots()[1]!.dataJson as Record<string, unknown>;
    expect(Object.keys(snap)).toEqual(["basics", "audienceAndGoals", "styleAndConstraints", "researchAndSources"]);
    expect(JSON.stringify(snap)).not.toContain(key);
  });

  it("unknown nested fields (scalar, object and array) in every known section survive a meaningful save unchanged", async () => {
    const nested = {
      basics: { nb: { k: 1 } },
      audienceAndGoals: { na: ["a", "b"] },
      styleAndConstraints: { ns: "s" },
      researchAndSources: { nr: 7 },
    };
    seed({ intakeDraft: withUnknown({}, nested) });
    await save(currentRevision(), withState((s) => void (s.basics.title = "Changed")));
    for (const [section, add] of Object.entries(nested)) {
      expect((draftOf()[section] as Record<string, unknown>)).toMatchObject(add);
    }
  });

  it("explicit reconciliation preserves unknown top-level and nested draft keys and still creates a new snapshot", async () => {
    seed({ intakeDraft: withUnknown({ legacyTop: { a: 1 } }, { styleAndConstraints: { legacyNote: "keep" } }) });
    row().title = "Live drift";
    const res = await save(currentRevision(), withState((s) => void (s.basics.title = "Live drift")), "reconcile");
    expect(res.outcome).toBe("reconciled");
    expect(draftOf().legacyTop).toEqual({ a: 1 });
    expect((draftOf().styleAndConstraints as Record<string, unknown>).legacyNote).toBe("keep");
    expect(snapshots()).toHaveLength(2);
    expect(Object.keys(snapshots()[1]!.dataJson as object)).not.toContain("legacyTop");
  });

  it("known optional fields cleared by the candidate stay cleared while unknown siblings are untouched", async () => {
    seed({ intakeDraft: withUnknown({ legacyTop: 1 }, { audienceAndGoals: { keepMe: true }, styleAndConstraints: { keepMeToo: [1] } }) });
    await save(
      currentRevision(),
      withState((s) => {
        s.audienceAndGoals.commercialGoal = null;
        s.styleAndConstraints.constraints = null;
        s.styleAndConstraints.knownCompetitors = [];
        s.researchAndSources.sourceLinks = [];
      }),
    );
    const d = draftOf() as Record<string, Record<string, unknown>>;
    expect(d.audienceAndGoals).not.toHaveProperty("commercialGoal");
    expect(d.styleAndConstraints).not.toHaveProperty("constraints");
    expect(d.styleAndConstraints).not.toHaveProperty("knownCompetitors");
    expect(d.researchAndSources).not.toHaveProperty("sourceLinks");
    expect(d.audienceAndGoals!.keepMe).toBe(true);
    expect(d.styleAndConstraints!.keepMeToo).toEqual([1]);
    expect(d.legacyTop).toBe(1);
  });

  it("known arrays are replaced completely (no element merge) while unknown arrays beside them are untouched", async () => {
    seed({ intakeDraft: withUnknown({}, { audienceAndGoals: { unknownList: ["u1", "u2"] } }) });
    await save(currentRevision(), withState((s) => void (s.audienceAndGoals.learningOutcomes = ["Only one"])));
    const a = (draftOf() as Record<string, Record<string, unknown>>).audienceAndGoals!;
    expect(a.learningOutcomes).toEqual(["Only one"]);
    expect(a.unknownList).toEqual(["u1", "u2"]);
  });

  it("unknown draft keys are excluded from the editable projection and from the revision hash", async () => {
    seed();
    const before = currentRevision();
    const draft = withUnknown({ legacyTop: { a: 1 } }, { basics: { n1: 1 }, researchAndSources: { n2: [1] } });
    row().intakeDraft = draft;
    expect(currentRevision()).toBe(before);
    const live = projectLiveIntake(row() as never);
    expect(live.ok).toBe(true);
    if (live.ok) expect(JSON.stringify(live.value)).not.toMatch(/legacyTop|"n1"|"n2"/);
  });

  it("no-op save with unknown draft keys writes nothing (the unknown data is not rewritten, reordered or re-stamped)", async () => {
    seed({ intakeDraft: withUnknown({ legacyTop: { z: 1, a: 2 } }, { styleAndConstraints: { legacyNote: "keep" } }) });
    const before = dbImage();
    const res = await save(currentRevision(), baseState());
    expect(res.outcome).toBe("unchanged");
    expect(dbImage()).toBe(before);
  });

  it("a meaningful save never mutates the historical snapshot rows, even when unknown draft keys exist", async () => {
    seed({ intakeDraft: withUnknown({ legacyTop: 1 }, { basics: { n: 1 } }) });
    const historical = structuredClone(snapshots()[0]);
    await save(currentRevision(), withState((s) => void (s.basics.title = "Changed")));
    expect(snapshots()[0]).toEqual(historical);
    expect(snapshots()).toHaveLength(2);
  });

  it("preservation never bypasses fail-closed handling: a malformed live draft is rejected before any write, unknown keys or not", async () => {
    seed({ intakeDraft: { ...withUnknown({ legacyTop: 1 }), audienceAndGoals: { learningOutcomes: "not-a-list" } } });
    const before = dbImage();
    await expect(save(`v1.snap-1.${"e".repeat(64)}`, baseState())).rejects.toMatchObject(coded(409, "INTAKE_LIVE_DATA_MALFORMED"));
    await expect(save(`v1.snap-1.${"e".repeat(64)}`, baseState(), "reconcile")).rejects.toMatchObject(coded(409, "INTAKE_LIVE_DATA_MALFORMED"));
    expect(dbImage()).toBe(before);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// UX-3C.5A.3.2 F06: the stale-equal ("unchanged") exception is taken ONLY for mode=save, a recognized v1 token, readable live data, a readable latest
// snapshot, sync === in_sync and a candidate equal to the current live state. Every other combination is a conflict that writes nothing.
// PREPARED, NOT RUN by the implementer.
// ---------------------------------------------------------------------------------------------------------------------
describe("completed intake: stale-equal exception is closed to every non-approved case (F06)", () => {
  const rawReq = (baseRevision: string, mode: "save" | "reconcile") => ({ baseRevision, mode, state: baseState() }) as never;
  const submitRaw = (baseRevision: string, mode: "save" | "reconcile") => saveCompletedIntake({ workspaceId: WS, courseId: COURSE, request: rawReq(baseRevision, mode) });
  const STALE = `v1.snap-1.${"b".repeat(64)}`;

  it.each(["save", "reconcile"] as const)("a MALFORMED token that bypasses the request schema never reaches the equality path (%s) and writes nothing", async (mode) => {
    seed();
    const before = dbImage();
    for (const token of ["garbage", "", "v1.snap-1.short", `v1..${"b".repeat(64)}`, `V1.snap-1.${"b".repeat(64)}`]) {
      await expect(submitRaw(token, mode)).rejects.toMatchObject(coded(409, "INTAKE_REVISION_CONFLICT"));
    }
    expect(dbImage()).toBe(before);
  });

  it("no snapshot: a stale v1 token with a candidate equal to the live state conflicts (no_snapshot is not in_sync) and creates no snapshot", async () => {
    seed({ snapshotData: null });
    const before = dbImage();
    await expect(save(`v1.-.${"b".repeat(64)}`, baseState())).rejects.toMatchObject(coded(409, "INTAKE_REVISION_CONFLICT"));
    expect(dbImage()).toBe(before);
    expect(snapshots()).toHaveLength(0);
  });

  it("unreadable snapshot: a stale v1 token with an equal candidate conflicts and the unreadable snapshot is untouched", async () => {
    seed({ snapshotData: { basics: "not-an-object" } });
    const before = dbImage();
    await expect(save(STALE, baseState())).rejects.toMatchObject(coded(409, "INTAKE_REVISION_CONFLICT"));
    expect(dbImage()).toBe(before);
  });

  it("diverged: a stale v1 token whose candidate equals the DIVERGED live state conflicts and creates no snapshot", async () => {
    seed();
    row().title = "Drifted";
    const before = dbImage();
    await expect(save(STALE, withState((s) => void (s.basics.title = "Drifted")))).rejects.toMatchObject(coded(409, "INTAKE_REVISION_CONFLICT"));
    expect(dbImage()).toBe(before);
  });

  it("unreadable live data: the equality path is unreachable for a recognized v1 token in either mode", async () => {
    seed({ intakeDraft: { audienceAndGoals: { learningOutcomes: 5 } } });
    const before = dbImage();
    for (const mode of ["save", "reconcile"] as const) {
      await expect(submitRaw(STALE, mode)).rejects.toMatchObject(coded(409, "INTAKE_LIVE_DATA_MALFORMED"));
    }
    expect(dbImage()).toBe(before);
  });

  it("reconcile never takes the equality exception: a stale reconcile whose candidate equals the in-sync live state conflicts", async () => {
    seed();
    const before = dbImage();
    await expect(save(STALE, baseState(), "reconcile")).rejects.toMatchObject(coded(409, "INTAKE_REVISION_CONFLICT"));
    expect(dbImage()).toBe(before);
  });

  it("a stale v1 token with a DIFFERENT candidate conflicts and is never retried automatically (exactly one transaction, no snapshot)", async () => {
    seed();
    const tx = vi.spyOn(fakePrisma, "$transaction");
    await expect(save(STALE, withState((s) => void (s.basics.title = "Different")))).rejects.toMatchObject(coded(409, "INTAKE_REVISION_CONFLICT"));
    expect(tx).toHaveBeenCalledTimes(1);
    expect(snapshots()).toHaveLength(1);
  });

  it("the approved exception: stale v1 + save + readable + in_sync + equal candidate returns unchanged with the CURRENT revision and writes nothing", async () => {
    seed();
    const before = dbImage();
    const res = await save(STALE, baseState());
    expect(res.outcome).toBe("unchanged");
    expect(res.intake.revision).toBe(currentRevision());
    expect(dbImage()).toBe(before);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// UX-3C.5A.3.2F: unknown-field PROVENANCE (D1-D3). PREPARED, NOT RUN by the implementer.
//   draft-only unknown keys stay in the draft; only unknown fields of a READABLE previous structured snapshot are carried forward at the same path;
//   when both hold the same unknown key the HISTORICAL value goes into the new snapshot and the DRAFT value stays in the draft.
// ---------------------------------------------------------------------------------------------------------------------
describe("completed intake: unknown-field provenance (D1-D3)", () => {
  const draftOf = () => row().intakeDraft as Record<string, Record<string, unknown>>;
  const snapOf = (i: number) => snapshots()[i]!.dataJson as Record<string, Record<string, unknown>>;
  const historicalWith = (extras: Record<string, Record<string, unknown>>, top: Record<string, unknown> = {}) => {
    const s = serializeCompletedIntakeSnapshot(baseState()) as Record<string, Record<string, unknown>>;
    for (const [section, add] of Object.entries(extras)) s[section] = { ...s[section], ...add };
    return { ...s, ...top };
  };
  const draftWith = (nested: Record<string, Record<string, unknown>>, top: Record<string, unknown> = {}) => {
    const d = buildPersistedIntakeDraft(null, baseState());
    const out: Record<string, unknown> = { ...d, ...top };
    for (const [section, add] of Object.entries(nested)) out[section] = { ...(d[section] as object), ...add };
    return out;
  };

  it("a draft-only unknown nested field (every section) stays in the draft and is NOT in the new snapshot", async () => {
    const nested = { basics: { dB: 1 }, audienceAndGoals: { dA: [1] }, styleAndConstraints: { dS: { x: 1 } }, researchAndSources: { dR: "r" } };
    seed({ intakeDraft: draftWith(nested) });
    await save(currentRevision(), withState((s) => void (s.basics.title = "Changed")));
    for (const [section, add] of Object.entries(nested)) {
      expect(draftOf()[section]).toMatchObject(add);
      for (const key of Object.keys(add)) expect(snapOf(1)[section]).not.toHaveProperty(key);
    }
  });

  it("a compatible unknown field of the previous snapshot is carried forward at the SAME path; an unknown top-level historical key is not", async () => {
    seed({ snapshotData: historicalWith({ styleAndConstraints: { histNote: "h" }, researchAndSources: { histObj: { a: [1] } } }, { histTop: "x" }) });
    const before = structuredClone(snapshots()[0]);
    await save(currentRevision(), withState((s) => void (s.basics.title = "Changed")));
    expect(snapOf(1).styleAndConstraints!.histNote).toBe("h");
    expect(snapOf(1).researchAndSources!.histObj).toEqual({ a: [1] });
    expect(snapOf(1)).not.toHaveProperty("histTop");
    expect(snapshots()[0]).toEqual(before);
  });

  it("the same unknown nested key in the draft and in the previous snapshot with DIFFERENT values: draft keeps its value, the new snapshot gets the historical value", async () => {
    seed({
      intakeDraft: draftWith({ styleAndConstraints: { sharedKey: "DRAFT value" } }),
      snapshotData: historicalWith({ styleAndConstraints: { sharedKey: "HISTORICAL value" } }),
    });
    const before = structuredClone(snapshots()[0]);
    await save(currentRevision(), withState((s) => void (s.basics.title = "Changed")));
    expect(draftOf().styleAndConstraints!.sharedKey).toBe("DRAFT value");
    expect(snapOf(1).styleAndConstraints!.sharedKey).toBe("HISTORICAL value");
    expect(snapshots()[0]).toEqual(before);
  });

  it("explicit reconciliation follows the same provenance policy", async () => {
    seed({
      intakeDraft: draftWith({ styleAndConstraints: { draftOnly: 1, sharedKey: "DRAFT value" } }, { topDraft: true }),
      snapshotData: historicalWith({ styleAndConstraints: { histNote: "h", sharedKey: "HISTORICAL value" } }),
    });
    row().title = "Live drift";
    const res = await save(currentRevision(), withState((s) => void (s.basics.title = "Live drift")), "reconcile");
    expect(res.outcome).toBe("reconciled");
    expect(snapOf(1).styleAndConstraints).toMatchObject({ histNote: "h", sharedKey: "HISTORICAL value" });
    expect(snapOf(1).styleAndConstraints).not.toHaveProperty("draftOnly");
    expect(snapOf(1)).not.toHaveProperty("topDraft");
    expect(draftOf().styleAndConstraints).toMatchObject({ draftOnly: 1, sharedKey: "DRAFT value" });
    expect((row().intakeDraft as Record<string, unknown>).topDraft).toBe(true);
  });

  it("a MISSING previous snapshot never causes draft-only unknown fields to be promoted (reconcile creates snapshot version 1)", async () => {
    seed({ snapshotData: null, intakeDraft: draftWith({ researchAndSources: { draftOnly: 1 } }, { topDraft: 1 }) });
    const res = await save(currentRevision(), baseState(), "reconcile");
    expect(res.intake.snapshot.version).toBe(1);
    expect(snapOf(0).researchAndSources).not.toHaveProperty("draftOnly");
    expect(snapOf(0)).not.toHaveProperty("topDraft");
    expect(draftOf().researchAndSources).toMatchObject({ draftOnly: 1 });
  });

  it("an UNREADABLE previous snapshot contributes nothing (its extras are not copied) and draft-only fields are still not promoted; the old row is untouched", async () => {
    const unreadable = { basics: { title: 5, histExtra: "h" }, styleAndConstraints: { histNote: "h" } };
    seed({ snapshotData: unreadable, intakeDraft: draftWith({ styleAndConstraints: { draftOnly: 1 } }) });
    const res = await save(currentRevision(), baseState(), "reconcile");
    expect(res.outcome).toBe("reconciled");
    expect(snapOf(1).basics).not.toHaveProperty("histExtra");
    expect(snapOf(1).styleAndConstraints).not.toHaveProperty("histNote");
    expect(snapOf(1).styleAndConstraints).not.toHaveProperty("draftOnly");
    expect(snapshots()[0]!.dataJson).toEqual(unreadable);
    expect(draftOf().styleAndConstraints).toMatchObject({ draftOnly: 1 });
  });

  it("a malformed or oversized HISTORICAL extra is not copied into the new valid snapshot", async () => {
    const deep = { a: { b: { c: { d: { e: { f: 1 } } } } } };
    seed({ snapshotData: historicalWith({ basics: { tooDeep: deep, huge: "x".repeat(10_001), ok: 1 } }) });
    await save(currentRevision(), withState((s) => void (s.basics.title = "Changed")));
    expect(snapOf(1).basics).not.toHaveProperty("tooDeep");
    expect(snapOf(1).basics).not.toHaveProperty("huge");
    expect(snapOf(1).basics!.ok).toBe(1);
  });

  it("a historical value under a KNOWN field name never shadows the authoritative state: the new snapshot carries the reconciled value and keeps only true extras", async () => {
    const hist = historicalWith({}) as Record<string, Record<string, unknown>>;
    hist.basics = { ...hist.basics, title: "Historical title", histExtra: 99 };
    seed({ snapshotData: hist }); // live title differs from the snapshot -> diverged
    const res = await save(currentRevision(), baseState(), "reconcile");
    expect(res.outcome).toBe("reconciled");
    expect(snapOf(1).basics!.title).toBe("API Basics");
    expect(snapOf(1).basics!.histExtra).toBe(99);
  });

  it("an inactive destinationPlatformOther stays draft-only: never in the projection, the revision or the new snapshot", async () => {
    seed({ intakeDraft: draftWith({ basics: { destinationPlatformOther: "Own site" } }) });
    const before = currentRevision();
    await save(before, withState((s) => void (s.basics.title = "Changed")));
    expect(draftOf().basics!.destinationPlatformOther).toBe("Own site");
    expect(snapOf(1).basics).not.toHaveProperty("destinationPlatformOther");
    row().intakeDraft = draftWith({ basics: { destinationPlatformOther: "Other value" } });
    const live = projectLiveIntake(row() as never);
    expect(live.ok && JSON.stringify(live.value)).not.toContain("Other value");
  });
});
