import { describe, expect, it } from "vitest";
import {
  invalidateScriptsForApprovedOutline,
  lessonDependencySignature,
  planOutlineInvalidation,
  type PlanLesson,
  type PlanModule,
  type PlanScript,
  type PlanTopic,
} from "../src/modules/lifecycle/outlineDependencyInvalidation";

/**
 * UX-3C.5A.4B.5.6 (F51 / F52; D71-D73). Pure planner + transaction adapter. Synthetic fixtures only; no database, no provider, no mocks (the adapter runs against a recording stub).
 * Names: Ox = outline generation x, Lx = a lesson row of generation x. A fork copies a lesson into a NEW row with forkedFromId = the old row's id.
 */
const lesson = (id: string, moduleId: string, over: Partial<PlanLesson> = {}): PlanLesson => ({ id, moduleId, title: "T", objective: "O", duration: 10, forkedFromId: null, ...over });
const mod = (id: string, outlineVersionId: string, title = "M"): PlanModule => ({ id, outlineVersionId, title });
const topic = (lessonId: string, order: number, title: string): PlanTopic => ({ lessonId, order, title });
const script = (id: string, lessonId: string, outlineVersionId: string): PlanScript => ({ id, lessonId, outlineVersionId });
const reasonOf = (v: { scriptId: string; reason: string | null }[], id: string) => v.find((x) => x.scriptId === id)?.reason;

/** n unchanged generations o0..o(n-1): lesson Lk in module Mk of outline Ok, Lk forked from L(k-1). */
function chain(n: number, over: (k: number) => Partial<PlanLesson> = () => ({})) {
  const lessons: PlanLesson[] = [];
  const modules: PlanModule[] = [];
  for (let k = 0; k < n; k += 1) {
    modules.push(mod(`M${k}`, `O${k}`));
    lessons.push(lesson(`L${k}`, `M${k}`, { forkedFromId: k === 0 ? null : `L${k - 1}`, ...over(k) }));
  }
  return { lessons, modules };
}

describe("F51: multi-generation lineage", () => {
  it("O0 -> O1 unchanged -> O2 changed: the ORIGINAL O0 script is invalidated at O2 (it escaped the old immediate-previous comparison)", () => {
    const { lessons, modules } = chain(3, (k) => (k === 2 ? { title: "Changed" } : {}));
    const s = [script("S0", "L0", "O0")];
    expect(reasonOf(planOutlineInvalidation({ newOutlineVersionId: "O1", scripts: s, lessons, modules, topics: [] }), "S0")).toBe(null); // O1 is unchanged: preserved
    expect(reasonOf(planOutlineInvalidation({ newOutlineVersionId: "O2", scripts: s, lessons, modules, topics: [] }), "S0")).toBe("CONTENT_CHANGED");
  });
  it("many unchanged generations before a meaningful change (no depth limit, no recursion): 3000 generations", () => {
    const n = 3000;
    const { lessons, modules } = chain(n, (k) => (k === n - 1 ? { duration: 99 } : {}));
    const s = [script("S0", "L0", "O0")];
    expect(reasonOf(planOutlineInvalidation({ newOutlineVersionId: `O${n - 2}`, scripts: s, lessons, modules, topics: [] }), "S0")).toBe(null);
    expect(reasonOf(planOutlineInvalidation({ newOutlineVersionId: `O${n - 1}`, scripts: s, lessons, modules, topics: [] }), "S0")).toBe("CONTENT_CHANGED");
  });
  it("a fully regenerated outline WITHOUT lineage invalidates live scripts of EVERY older generation, not only the previous one", () => {
    const { lessons, modules } = chain(2);
    lessons.push(lesson("LN", "MN")); // regenerated: no forkedFromId
    modules.push(mod("MN", "O9"));
    const s = [script("S0", "L0", "O0"), script("S1", "L1", "O1")];
    const v = planOutlineInvalidation({ newOutlineVersionId: "O9", scripts: s, lessons, modules, topics: [] });
    expect([reasonOf(v, "S0"), reasonOf(v, "S1")]).toEqual(["LESSON_REMOVED", "LESSON_REMOVED"]);
  });
  it("a removed lesson is invalidated; a lesson reintroduced WITHOUT lineage does not revive it; a restore-fork from the original basis resolves to its own descendant only", () => {
    const { lessons, modules } = chain(2);
    modules.push(mod("M2", "O2"), mod("M3", "O3"));
    lessons.push(lesson("LX", "M2")); // O2: a different lesson, L1 is gone
    lessons.push(lesson("Lre", "M3")); // O3: "reintroduced" new row, no lineage
    const s = [script("S0", "L0", "O0")];
    expect(reasonOf(planOutlineInvalidation({ newOutlineVersionId: "O2", scripts: s, lessons, modules, topics: [] }), "S0")).toBe("LESSON_REMOVED");
    expect(reasonOf(planOutlineInvalidation({ newOutlineVersionId: "O3", scripts: s, lessons, modules, topics: [] }), "S0")).toBe("LESSON_REMOVED");
    lessons.push(lesson("Lfork", "M3", { forkedFromId: "L0" })); // an explicit fork from the original basis (restore) is a real lineage descendant
    expect(reasonOf(planOutlineInvalidation({ newOutlineVersionId: "O3", scripts: s, lessons, modules, topics: [] }), "S0")).toBe(null);
  });
  it("a script on a lesson of the newly approved outline itself is preserved", () => {
    const { lessons, modules } = chain(1);
    expect(reasonOf(planOutlineInvalidation({ newOutlineVersionId: "O0", scripts: [script("S0", "L0", "O0")], lessons, modules, topics: [] }), "S0")).toBe(null);
  });
  it("unrelated lessons remain eligible while only the changed lesson's script is invalidated", () => {
    const { lessons, modules } = chain(2);
    lessons.push(lesson("B0", "M0", { title: "B" }), lesson("B1", "M1", { title: "B", forkedFromId: "B0" }));
    lessons.find((l) => l.id === "L1")!.title = "A changed";
    const v = planOutlineInvalidation({ newOutlineVersionId: "O1", scripts: [script("SA", "L0", "O0"), script("SB", "B0", "O0")], lessons, modules, topics: [] });
    expect([reasonOf(v, "SA"), reasonOf(v, "SB")]).toEqual(["CONTENT_CHANGED", null]);
  });
  it("a lesson added in the new outline stales nothing", () => {
    const { lessons, modules } = chain(2);
    lessons.push(lesson("NEW", "M1", { title: "brand new" }));
    expect(reasonOf(planOutlineInvalidation({ newOutlineVersionId: "O1", scripts: [script("S0", "L0", "O0")], lessons, modules, topics: [] }), "S0")).toBe(null);
  });
});

describe("F52: the approved D72 equivalence matrix (pure)", () => {
  const run = (mutate: (l: PlanLesson[], m: PlanModule[], t: PlanTopic[]) => void) => {
    const { lessons, modules } = chain(2);
    const topics = [topic("L0", 1, "t1"), topic("L0", 2, "t2"), topic("L1", 1, "t1"), topic("L1", 2, "t2")];
    mutate(lessons, modules, topics);
    return reasonOf(planOutlineInvalidation({ newOutlineVersionId: "O1", scripts: [script("S0", "L0", "O0")], lessons, modules, topics }), "S0");
  };
  it("unchanged copy is preserved", () => expect(run(() => undefined)).toBe(null));
  it("lesson title invalidates", () => expect(run((l) => (l[1]!.title = "x"))).toBe("CONTENT_CHANGED"));
  it("lesson objective invalidates", () => expect(run((l) => (l[1]!.objective = "x"))).toBe("CONTENT_CHANGED"));
  it("lesson duration invalidates", () => expect(run((l) => (l[1]!.duration = 11))).toBe("CONTENT_CHANGED"));
  it("a topic title invalidates", () => expect(run((_l, _m, t) => (t[3]!.title = "x"))).toBe("CONTENT_CHANGED"));
  it("topic ORDERING invalidates", () =>
    expect(
      run((_l, _m, t) => {
        t[2]!.order = 2;
        t[3]!.order = 1;
      }),
    ).toBe("CONTENT_CHANGED"));
  it("a removed topic and an added topic invalidate", () => {
    expect(run((_l, _m, t) => t.pop())).toBe("CONTENT_CHANGED");
    expect(run((_l, _m, t) => t.push(topic("L1", 3, "t3")))).toBe("CONTENT_CHANGED");
  });
  it("normalisation preserved: a null objective equals an empty one, a null duration equals an absent one", () => {
    expect(
      run((l) => {
        l[0]!.objective = null;
        l[1]!.objective = "";
        l[0]!.duration = null;
        l[1]!.duration = null;
      }),
    ).toBe(null);
  });
  it("resolved MODULE TITLE: a module rename invalidates", () => expect(run((_l, m) => (m[1]!.title = "Renamed"))).toBe("CONTENT_CHANGED"));
  it("moving a lesson to a module with a DIFFERENT title invalidates; with the SAME title it is preserved", () => {
    expect(
      run((l, m) => {
        m.push(mod("MX", "O1", "Other"));
        l[1]!.moduleId = "MX";
      }),
    ).toBe("CONTENT_CHANGED");
    expect(
      run((l, m) => {
        m.push(mod("MY", "O1", "M")); // same title as the original module, different module row
        l[1]!.moduleId = "MY";
      }),
    ).toBe(null);
  });
  it("delimiter-collision regression: values that collided under '::' / '||' concatenation produce DIFFERENT canonical signatures", () => {
    const a = lessonDependencySignature({ title: "x::y", objective: "", duration: null }, "M", []);
    const b = lessonDependencySignature({ title: "x", objective: "y", duration: null }, "M", []);
    expect(a === b).toBe(false);
    const t1 = lessonDependencySignature({ title: "t", objective: "", duration: null }, "M", [topic("L", 1, "a||b")]);
    const t2 = lessonDependencySignature({ title: "t", objective: "", duration: null }, "M", [topic("L", 1, "a"), topic("L", 2, "b")]);
    expect(t1 === t2).toBe(false);
  });
  it("lesson order is not part of the signature (only generation inputs are)", () => {
    const a = lessonDependencySignature({ title: "t", objective: "o", duration: 5 }, "M", []);
    expect(a).toBe(lessonDependencySignature({ title: "t", objective: "o", duration: 5 }, "M", []));
  });
});

describe("F51: fail-closed lineage safeguards", () => {
  it("missing basis lesson, missing basis module and an outline contradiction fail closed", () => {
    const { lessons, modules } = chain(2);
    const v = planOutlineInvalidation({
      newOutlineVersionId: "O1",
      scripts: [script("a", "NOPE", "O0"), script("b", "L0", "O7")],
      lessons,
      modules,
      topics: [],
    });
    expect([reasonOf(v, "a"), reasonOf(v, "b")]).toEqual(["BASIS_LESSON_MISSING", "BASIS_OUTLINE_CONTRADICTION"]);
    const noModule = planOutlineInvalidation({ newOutlineVersionId: "O1", scripts: [script("c", "L0", "O0")], lessons, modules: modules.filter((m) => m.id !== "M0"), topics: [] });
    expect(reasonOf(noModule, "c")).toBe("BASIS_MODULE_MISSING");
  });
  it("cyclic lineage fails closed", () => {
    const { lessons, modules } = chain(2);
    lessons.find((l) => l.id === "L0")!.forkedFromId = "L1"; // L0 <-> L1
    expect(reasonOf(planOutlineInvalidation({ newOutlineVersionId: "O5", scripts: [script("S0", "L0", "O0")], lessons, modules, topics: [] }), "S0")).toBe("LINEAGE_CYCLE");
  });
  it("ambiguous descendants (two lessons of the new outline forked from one basis) fail closed", () => {
    const { lessons, modules } = chain(2);
    lessons.push(lesson("L1b", "M1", { forkedFromId: "L0" }));
    expect(reasonOf(planOutlineInvalidation({ newOutlineVersionId: "O1", scripts: [script("S0", "L0", "O0")], lessons, modules, topics: [] }), "S0")).toBe("LINEAGE_AMBIGUOUS");
  });
  it("a descendant whose module is missing, and a lesson with a child in ANOTHER course, fail closed", () => {
    const { lessons, modules } = chain(3);
    expect(reasonOf(planOutlineInvalidation({ newOutlineVersionId: "O2", scripts: [script("S0", "L0", "O0")], lessons, modules: modules.filter((m) => m.id !== "M1"), topics: [] }), "S0")).toBe("LINEAGE_CONTRADICTION");
    expect(reasonOf(planOutlineInvalidation({ newOutlineVersionId: "O2", scripts: [script("S0", "L0", "O0")], lessons, modules, topics: [], contradictoryParentIds: new Set(["L1"]) }), "S0")).toBe("LINEAGE_CONTRADICTION");
  });
  it("a script on a branch that is not an ancestor of the new outline (restore from an older version) is invalidated, never matched by title or position", () => {
    const { lessons, modules } = chain(2); // L1 is on the O1 branch
    modules.push(mod("M3", "O3"));
    lessons.push(lesson("L3", "M3", { forkedFromId: "L0" })); // O3 was forked from O0, not from O1
    const v = planOutlineInvalidation({ newOutlineVersionId: "O3", scripts: [script("S1", "L1", "O1")], lessons, modules, topics: [] });
    expect(reasonOf(v, "S1")).toBe("LESSON_REMOVED");
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// The transaction adapter, against a recording stub
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
interface Row {
  [k: string]: unknown;
}
function stubTx(opts: { scripts: Row[]; lessons: Row[]; modules: Row[]; topics: Row[] }) {
  const calls: string[] = [];
  const rec = <T>(name: string, v: T) => async (..._a: unknown[]): Promise<T> => {
    calls.push(name);
    return v;
  };
  const tx = {
    scriptVersion: {
      findMany: async (a: { where: { status: { in: string[] } } }) => {
        calls.push("scriptVersion.findMany");
        return opts.scripts.filter((s) => a.where.status.in.includes(s.status as string));
      },
      updateMany: async (a: { where: { id: { in: string[] }; status: { in: string[] } }; data: { status: string } }) => {
        calls.push("scriptVersion.updateMany");
        for (const r of opts.scripts) if (a.where.id.in.includes(r.id as string) && a.where.status.in.includes(r.status as string)) r.status = a.data.status;
        return { count: 0 };
      },
    },
    lesson: {
      findMany: async (a: { where: { courseId?: string; forkedFromId?: { in: string[] } } }) => {
        calls.push("lesson.findMany");
        if (a.where.forkedFromId) return opts.lessons.filter((l) => l.forkedFromId && a.where.forkedFromId!.in.includes(l.forkedFromId as string));
        return opts.lessons.filter((l) => l.courseId === a.where.courseId);
      },
    },
    module: { findMany: rec("module.findMany", opts.modules) },
    topic: { findMany: rec("topic.findMany", opts.topics) },
    slideDeckVersion: { findMany: rec("slideDeckVersion.findMany", [{ id: "deck-1" }]), updateMany: rec("slideDeckVersion.updateMany", { count: 1 }) },
    audioVersion: { findMany: rec("audioVersion.findMany", [{ id: "aud-1" }]), updateMany: rec("audioVersion.updateMany", { count: 1 }) },
    videoVersion: { updateMany: rec("videoVersion.updateMany", { count: 1 }) },
  };
  return { tx: tx as never, calls };
}
const dbLesson = (id: string, moduleId: string, over: Row = {}): Row => ({ id, courseId: "C1", moduleId, order: 1, title: "T", objective: "O", duration: 10, forkedFromId: null, reviewStatus: "PENDING", metadataJson: null, ...over });
const dbModule = (id: string, outline: string, over: Row = {}): Row => ({ id, courseId: "C1", outlineVersionId: outline, order: 1, title: "M", objective: null, duration: null, reviewStatus: "PENDING", ...over });
const dbScript = (id: string, lessonId: string, outline: string, status = "APPROVED"): Row => ({ id, courseId: "C1", lessonId, outlineVersionId: outline, status });

describe("F51/F52 adapter (invalidateScriptsForApprovedOutline)", () => {
  it("stales the escaped script, never rewrites an already STALE version, and cascades Script -> Deck(+videos) -> Audio(+videos) in the existing order", async () => {
    const scripts = [dbScript("S0", "L0", "O0"), dbScript("SOLD", "L0", "O0", "STALE")];
    const { tx, calls } = stubTx({
      scripts,
      lessons: [dbLesson("L0", "M0"), dbLesson("L1", "M1", { forkedFromId: "L0" }), dbLesson("L2", "M2", { forkedFromId: "L1", title: "Changed" })],
      modules: [dbModule("M0", "O0"), dbModule("M1", "O1"), dbModule("M2", "O2")],
      topics: [],
    });
    const r = await invalidateScriptsForApprovedOutline(tx, "C1", "O2");
    expect(r.staledScriptIds).toEqual(["S0"]);
    expect(scripts.map((s) => s.status)).toEqual(["STALE", "STALE"]);
    const first = (n: string) => calls.indexOf(n);
    expect(first("scriptVersion.updateMany")).toBeLessThan(first("slideDeckVersion.updateMany"));
    // the EXISTING downstream helper order (unchanged): decks (+ the videos pinned to them), then audio (+ the videos pinned to it); videos never precede the deck cascade
    expect(first("slideDeckVersion.updateMany")).toBeLessThan(first("videoVersion.updateMany"));
    expect(first("slideDeckVersion.updateMany")).toBeLessThan(first("audioVersion.updateMany"));
    expect(calls.filter((c) => c === "videoVersion.updateMany").length).toBeGreaterThan(0);
  });
  it("preserves everything that is not a generation input: outline title (not even read), module objective / duration / order, lesson order, review status, metadata, unrelated lessons", async () => {
    const scripts = [dbScript("S0", "L0", "O0")];
    const { tx } = stubTx({
      scripts,
      lessons: [
        dbLesson("L0", "M0", { order: 1 }),
        dbLesson("L1", "M1", { forkedFromId: "L0", order: 9, reviewStatus: "APPROVED", metadataJson: { x: 1 } }),
        dbLesson("UNRELATED", "M1", { order: 2, title: "brand new" }),
      ],
      modules: [dbModule("M0", "O0", { order: 1, objective: "a", duration: 5 }), dbModule("M1", "O1", { order: 7, objective: "b", duration: 50, reviewStatus: "APPROVED" })],
      topics: [],
    });
    const r = await invalidateScriptsForApprovedOutline(tx, "C1", "O1");
    expect(r.staledScriptIds).toEqual([]);
    expect(scripts[0]!.status).toBe("APPROVED");
  });
  it("the query count is CONSTANT: a 10-generation, 60-script fixture issues exactly the same number of reads as a 1-script fixture", async () => {
    const build = (generations: number, perGen: number) => {
      const lessons: Row[] = [];
      const modules: Row[] = [];
      const scripts: Row[] = [];
      for (let g = 0; g < generations; g += 1) {
        modules.push(dbModule(`M${g}`, `O${g}`));
        for (let i = 0; i < perGen; i += 1) {
          lessons.push(dbLesson(`L${g}_${i}`, `M${g}`, { forkedFromId: g === 0 ? null : `L${g - 1}_${i}`, title: g === generations - 1 && i === 0 ? "changed" : "T" }));
          if (g === 0) scripts.push(dbScript(`S${i}`, `L0_${i}`, "O0"));
        }
      }
      return { lessons, modules, scripts, topics: [] as Row[] };
    };
    const small = build(2, 1);
    const big = build(10, 6);
    const a = stubTx(small);
    const b = stubTx(big);
    await invalidateScriptsForApprovedOutline(a.tx, "C1", "O1");
    const resBig = await invalidateScriptsForApprovedOutline(b.tx, "C1", "O9");
    const reads = (c: string[]) => c.filter((n) => /findMany$/.test(n) && /^(scriptVersion|lesson|module|topic)\./.test(n)).length;
    expect(reads(b.calls)).toBe(reads(a.calls));
    expect(resBig.staledScriptIds).toEqual(["S0"]); // only the changed lineage
    expect(big.scripts.filter((s) => s.status === "STALE")).toHaveLength(1);
  });
  it("a course with no live scripts is a no-op after ONE read", async () => {
    const { tx, calls } = stubTx({ scripts: [dbScript("S", "L0", "O0", "STALE")], lessons: [], modules: [], topics: [] });
    const r = await invalidateScriptsForApprovedOutline(tx, "C1", "O1");
    expect([r.staledScriptIds, calls]).toEqual([[], ["scriptVersion.findMany"]]);
  });
  it("cross-course lineage (a child of the basis lesson belongs to another course) fails closed for that script only", async () => {
    const scripts = [dbScript("S0", "L0", "O0"), dbScript("S9", "Z0", "O0")];
    const { tx } = stubTx({
      scripts,
      lessons: [
        dbLesson("L0", "M0"),
        dbLesson("L1", "M1", { forkedFromId: "L0" }),
        dbLesson("FOREIGN", "MF", { courseId: "OTHER", forkedFromId: "L0" }),
        dbLesson("Z0", "M0"),
        dbLesson("Z1", "M1", { forkedFromId: "Z0" }),
      ],
      modules: [dbModule("M0", "O0"), dbModule("M1", "O1")],
      topics: [],
    });
    const r = await invalidateScriptsForApprovedOutline(tx, "C1", "O1");
    expect(r.staledScriptIds).toEqual(["S0"]);
  });
});
