import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { installAvailableSlidePlanForTests } from "./helpers/slidePlanAvailabilityFixture";
import { SCRIPT_SECTIONS, makeDb, makeWorld, resetWorld, seedWorld } from "./helpers/slidePlanGenerationDb";

/**
 * UX-3C.5A.4B.5.5 (F46). Offline regression tests for the Course-first protection of Slide Plan V2 quote creation and NEW job acceptance, against the in-memory stand-in
 * (tests/helpers/slidePlanGenerationDb.ts). The stand-in runs statements sequentially: it proves ORDER, precedence, rollback and financial invariants, never concurrency. The
 * real-PostgreSQL counterparts are in slidePlanGeneration.f46.postgres.integration.test.ts (prepared, opt-in, not executed by this packet).
 */
const world = makeWorld();
(globalThis as { prisma?: unknown }).prisma = makeDb(world); // installed before lib/prisma is first imported
const svcP = import("../src/modules/generation/generation.service");
const gwP = import("../src/modules/generation/slidePlanGeneration");

const SRC = join(__dirname, "..", "src");
const src = (rel: string) => readFileSync(join(SRC, rel), "utf8");
const stripComments = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

let providerCalls = 0;
beforeEach(async () => {
  await installAvailableSlidePlanForTests();
  resetWorld(world);
  seedWorld(world);
  providerCalls = 0;
  const { aiProviders } = await import("../src/providers/ai/registry");
  for (const p of Object.values(aiProviders)) {
    (p as { generate: unknown }).generate = async () => {
      providerCalls++;
      throw new Error("a provider was called");
    };
  }
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const db = (): Any => (globalThis as Any).prisma;
const fail = async (p: Promise<unknown>): Promise<Any> => {
  try {
    await p;
  } catch (e) {
    return e;
  }
  return null;
};
async function quoteFor(lessonId = "L1", ws = "WS1", course = "C1") {
  const { createGenerationQuote } = await svcP;
  return createGenerationQuote(ws, course, "slide_plan", { lessonId });
}
async function jobFor(quoteId: string, key: string, ws = "WS1", course = "C1") {
  const { createGenerationJob } = await svcP;
  return createGenerationJob(ws, "U1", course, { quoteId, idempotencyKey: key });
}
const bal = () => world.balances.get("WS1")!;
const course = (id = "C1") => world.courses.find((c) => c.id === id)!;
const archive = (id = "C1") => {
  course(id).archivedAt = new Date();
  course(id).status = "ARCHIVED";
};
const restore = (id = "C1") => {
  course(id).archivedAt = null;
  course(id).status = "IN_PROGRESS";
};
/** Every durable financial / job / quote row, so a refusal can be proven to have changed nothing. */
const state = () => JSON.stringify({ jobs: world.jobs, ledger: world.ledger, balances: [...world.balances.entries()], quotes: world.quotes });
const codeOf = (e: Any) => [e?.status, e?.errorCode ?? null];

function wrap(target: Any, name: string, hook: (args: Any, orig: (a: Any) => Promise<Any>) => Promise<Any>) {
  const orig = target[name];
  target[name] = (a: Any) => hook(a, (x) => orig.call(target, x));
  return () => {
    target[name] = orig;
  };
}
const moveScript = () => {
  world.scripts.push({ id: "S1b", lessonId: "L1", courseId: "C1", status: "APPROVED", contentJson: { sections: JSON.parse(JSON.stringify(SCRIPT_SECTIONS)) } });
  world.lessons.find((l) => l.id === "L1")!.approvedScriptVersionId = "S1b";
};

describe("F46 archive protection: quote creation", () => {
  it("an ACTIVE course permits an otherwise valid slide_plan quote, stored under the Course lock; nothing financial is touched", async () => {
    world.events.length = 0;
    const q = await quoteFor();
    expect(world.quotes.map((x) => x.id)).toEqual([q.id]);
    expect(world.events.filter((e) => e === "lock:Course:FOR NO KEY UPDATE")).toHaveLength(1);
    expect([world.jobs.length, world.ledger.length, bal().availableCredits, bal().reservedCredits]).toEqual([0, 0, 1_000_000, 0]);
  });

  it("an ARCHIVED course refuses a NEW slide_plan quote with COURSE_ARCHIVED, decided under the Course lock; nothing is persisted and no provider is called", async () => {
    archive();
    world.events.length = 0;
    const e = await fail(quoteFor());
    expect(codeOf(e)).toEqual([409, "COURSE_ARCHIVED"]);
    expect(world.quotes).toHaveLength(0);
    expect(world.events.filter((x) => x === "lock:Course:FOR NO KEY UPDATE")).toHaveLength(1);
    expect([world.jobs.length, world.ledger.length, bal().availableCredits, bal().reservedCredits]).toEqual([0, 0, 1_000_000, 0]);
    expect(providerCalls).toBe(0);
  });

  // F71: the early archive check is generic-stage only; slide_plan keeps its pre-F46 precedence (input, ownership, resolution, availability BEFORE archive).
  it("F71: an archived course does not mask a slide_plan input / resolution error: the error equals the one an ACTIVE course returns", async () => {
    const { createGenerationQuote } = await svcP;
    for (const input of [undefined, {}, { lessonId: "" }, { lessonId: "L-missing" }, { lessonId: "L1", extra: 1 }] as Any[]) {
      restore();
      const active = codeOf(await fail(createGenerationQuote("WS1", "C1", "slide_plan", input)));
      archive();
      const archived = codeOf(await fail(createGenerationQuote("WS1", "C1", "slide_plan", input)));
      if (active[1] === null && active[0] === undefined) continue; // the input produced a valid quote on an active course: archive wins, covered above
      expect(archived).toEqual(active);
    }
  });

  it("F71: an archived course does not mask provider UNAVAILABLE for slide_plan (503 precedes the archive decision, as before F46)", async () => {
    const m = await import("../src/modules/slidePlanAvailability/slidePlanAvailability");
    await installAvailableSlidePlanForTests({ productionExecutionReady: false });
    restore();
    const active = codeOf(await fail(quoteFor()));
    archive();
    const archived = codeOf(await fail(quoteFor()));
    expect(active[0]).toBe(503);
    expect(archived).toEqual(active);
    m.clearSlidePlanAvailabilityInputForTests();
  });

  it("F71: foreign / missing course still 404s before archive, for slide_plan and generic stages", async () => {
    const { createGenerationQuote } = await svcP;
    archive();
    expect((await fail(createGenerationQuote("WS-other", "C1", "slide_plan", { lessonId: "L1" })))?.status).toBe(404);
    expect((await fail(createGenerationQuote("WS1", "C-missing", "slide_plan", { lessonId: "L1" })))?.status).toBe(404);
  });

  it("F71: a generic stage keeps its pre-F46 early archive refusal before any estimate (source order: archive check precedes estimateCreditsForStage in the generic path)", () => {
    const t = stripComments(src("modules/generation/generation.service.ts"));
    const fn = t.slice(t.indexOf("export async function createGenerationQuote"));
    const slideBranch = fn.indexOf("if (stage === SLIDE_PLAN_GENERATION_STAGE)");
    const early = fn.indexOf("if (isCourseArchived(owned)) throw archivedCourseError();");
    expect(slideBranch).toBeGreaterThan(-1);
    expect(early).toBeGreaterThan(slideBranch); // not applied to slide_plan before its own validation
    expect(early).toBeLessThan(fn.indexOf("estimateCreditsForStage(courseId, stage, stageInput)", early));
  });

  it("the authoritative archive decision is made UNDER the lock: a course archived after the early read (while the quote body was built) is still refused and nothing is stored", async () => {
    const restoreHook = wrap(db(), "$transaction", (a, orig) => {
      archive(); // archive commits after the early read and before the quote transaction takes the lock
      return orig(a);
    });
    let e: Any;
    try {
      e = await fail(quoteFor());
    } finally {
      restoreHook();
    }
    expect(codeOf(e)).toEqual([409, "COURSE_ARCHIVED"]);
    expect(world.quotes).toHaveLength(0);
  });

  it("restoring the course permits the same otherwise valid quote again", async () => {
    archive();
    expect(codeOf(await fail(quoteFor()))).toEqual([409, "COURSE_ARCHIVED"]);
    restore();
    const q = await quoteFor();
    expect(world.quotes.map((x) => x.id)).toEqual([q.id]);
  });
});

describe("F46 dependency protection: quote creation revalidates the frozen script basis under the lock", () => {
  it("a script that moved after the quote body was built is refused with the established SCRIPT_CHANGED; no quote row is written and the frozen snapshot is never replaced", async () => {
    const restoreHook = wrap(db(), "$transaction", (a, orig) => {
      moveScript();
      return orig(a);
    });
    let e: Any;
    try {
      e = await fail(quoteFor());
    } finally {
      restoreHook();
    }
    expect(codeOf(e)).toEqual([409, "SCRIPT_CHANGED"]);
    expect(world.quotes).toHaveLength(0);
  });

  it("a script that became STALE after the build keeps the established 400 SCRIPT_STALE; nothing is stored", async () => {
    const restoreHook = wrap(db(), "$transaction", (a, orig) => {
      world.scripts.find((s) => s.id === "S1")!.status = "STALE";
      return orig(a);
    });
    let e: Any;
    try {
      e = await fail(quoteFor());
    } finally {
      restoreHook();
    }
    expect(codeOf(e)).toEqual([400, "SCRIPT_STALE"]);
    expect(world.quotes).toHaveLength(0);
  });

  it("a lesson that belongs to another course is refused (404) and nothing is stored; a missing or foreign-workspace course is a 404 too", async () => {
    expect((await fail(quoteFor("LX", "WS1", "C1")))?.status).toBe(404); // LX belongs to C3
    expect((await fail(quoteFor("L1", "WS2", "C1")))?.status).toBe(404); // C1 belongs to WS1
    expect((await fail(quoteFor("L1", "WS1", "nope")))?.status).toBe(404);
    expect(world.quotes).toHaveLength(0);
  });

  it("an unchanged script persists the quote exactly as built (cost drivers, fingerprint, ceiling and generation mode are the pre-F46 values)", async () => {
    const q = await quoteFor();
    const stored = world.quotes[0]!.costDriversJson as Any;
    expect(stored.stageInput.lessonId).toBe("L1");
    expect(stored.stageInput.scriptVersionId).toBe("S1");
    expect(stored.executionMode).toBe("production");
    expect(stored.reservedCredits).toBe(q.estimatedCredits);
  });
});

describe("F46 archive protection: NEW acceptance, replay and accepted jobs", () => {
  it("a quote created BEFORE archive cannot initiate a genuinely new job AFTER archive: COURSE_ARCHIVED, and not one financial or job row changes", async () => {
    const q = await quoteFor();
    archive();
    const before = state();
    const e = await fail(jobFor(q.id, "k"));
    expect(codeOf(e)).toEqual([409, "COURSE_ARCHIVED"]);
    expect(state()).toBe(before);
    expect(providerCalls).toBe(0);
  });

  it("the authoritative decision is made UNDER the Course lock: archive committing after the early read and before the transaction still refuses, and the transaction rolls back nothing it wrote", async () => {
    const q = await quoteFor();
    const before = state();
    const restoreHook = wrap(db(), "$transaction", (a, orig) => {
      archive();
      return orig(a);
    });
    let e: Any;
    try {
      e = await fail(jobFor(q.id, "k"));
    } finally {
      restoreHook();
    }
    expect(codeOf(e)).toEqual([409, "COURSE_ARCHIVED"]);
    expect(state()).toBe(before);
    expect(world.events).not.toContain("reserve");
    expect(world.events).not.toContain("job.create");
  });

  it("EXISTING legitimate replay keeps its established behaviour after archive: the original job is returned, nothing is reserved, no second job or ledger entry", async () => {
    const q = await quoteFor();
    const first = await jobFor(q.id, "k");
    archive();
    const before = state();
    const again = await jobFor(q.id, "k");
    expect(again.id).toBe(first.id);
    expect(state()).toBe(before);
    // a second quote of the same lesson and script with the same client request id has the same EFFECTIVE key: still a replay of the original job
    const q2Row = await (async () => {
      restore();
      const q2 = await quoteFor();
      archive();
      return q2;
    })();
    const before2 = state();
    expect((await jobFor(q2Row.id, "k")).id).toBe(first.id);
    expect(state()).toBe(before2);
  });

  it("restoring the course permits the otherwise valid NEW acceptance: exactly one job, exactly one RESERVE, the balance moved once", async () => {
    const q = await quoteFor();
    archive();
    expect(codeOf(await fail(jobFor(q.id, "k")))).toEqual([409, "COURSE_ARCHIVED"]);
    restore();
    const job = await jobFor(q.id, "k");
    expect(job.status).toBe("queued");
    expect(world.jobs).toHaveLength(1);
    expect(world.ledger.filter((l) => l.type === "RESERVE")).toHaveLength(1);
    expect(bal()).toMatchObject({ availableCredits: 1_000_000 - q.estimatedCredits, reservedCredits: q.estimatedCredits });
  });

  it("archive alone does not cancel, release, refund or stale an ACCEPTED job; it can still be cancelled afterwards with its one full RELEASE", async () => {
    const { cancelGenerationJob } = await svcP;
    const q = await quoteFor();
    const job = await jobFor(q.id, "k");
    const snapshotBefore = JSON.stringify(world.jobs[0]!.inputSnapshot);
    archive();
    expect(world.jobs[0]).toMatchObject({ status: "QUEUED", errorCode: null });
    expect(bal()).toMatchObject({ availableCredits: 1_000_000 - q.estimatedCredits, reservedCredits: q.estimatedCredits });
    expect(JSON.stringify(world.jobs[0]!.inputSnapshot)).toBe(snapshotBefore);
    const out = await cancelGenerationJob("WS1", job.id);
    expect(out.status).toBe("cancelled");
    expect(bal()).toMatchObject({ availableCredits: 1_000_000, reservedCredits: 0 });
    expect(world.ledger.map((l) => l.type)).toEqual(["RESERVE", "RELEASE"]);
  });

  it("archive precedes the other new-request refusals: an archived course with a changed script reports COURSE_ARCHIVED (the course is not writable at all)", async () => {
    const q = await quoteFor();
    moveScript();
    archive();
    expect(codeOf(await fail(jobFor(q.id, "k")))).toEqual([409, "COURSE_ARCHIVED"]);
  });
});

describe("F46 dependency and snapshot protection at acceptance", () => {
  it("a valid current approved script permits acceptance; the job snapshot is byte-identical to the quote's frozen snapshot", async () => {
    const q = await quoteFor();
    const frozen = JSON.stringify(world.quotes[0]!.costDriversJson);
    const job = await jobFor(q.id, "k");
    expect(job.status).toBe("queued");
    expect(JSON.stringify(world.jobs[0]!.inputSnapshot)).toBe(frozen);
    expect(JSON.stringify(world.quotes[0]!.costDriversJson)).toBe(frozen); // the quote row was not rewritten
  });

  it("a script that changed between quote and acceptance is detected (SCRIPT_CHANGED) under the Course-locked transaction too; nothing is reserved and the quote stays unconsumed", async () => {
    const q = await quoteFor();
    // the pre-checks (outside the transaction) pass; the script moves at the first lesson read INSIDE the transaction, i.e. at the locked re-verification
    let armed = false;
    let fired = false;
    const r1 = wrap(db(), "$transaction", (a, orig) =>
      orig(async (tx: Any) => {
        armed = true;
        try {
          return await a(tx);
        } finally {
          armed = false;
        }
      }),
    );
    const r2 = wrap(db().lesson, "findUnique", async (a, orig) => {
      if (armed && !fired) {
        fired = true;
        moveScript();
      }
      return orig(a);
    });
    let e: Any;
    try {
      e = await fail(jobFor(q.id, "k"));
    } finally {
      r2();
      r1();
    }
    expect(fired).toBe(true);
    expect(codeOf(e)).toEqual([409, "SCRIPT_CHANGED"]);
    expect(world.jobs).toHaveLength(0);
    expect(world.ledger).toHaveLength(0);
    expect(bal()).toMatchObject({ availableCredits: 1_000_000, reservedCredits: 0 });
    expect(world.events).toContain("ROLLBACK");
  });

  it("a stale / superseded script before acceptance is refused under the established contract with no financial change", async () => {
    const q = await quoteFor();
    world.scripts.find((s) => s.id === "S1")!.status = "STALE";
    const before = state();
    const e = await fail(jobFor(q.id, "k"));
    expect(e?.status).toBe(409);
    expect(e?.errorCode).toBe("SCRIPT_CHANGED");
    expect(state()).toBe(before);
  });

  it("foreign identities are refused: a quote of another workspace / course is a 404 and a lesson of another course cannot be quoted", async () => {
    const q = await quoteFor();
    const before = state();
    expect((await fail(jobFor(q.id, "k", "WS2", "C2")))?.status).toBe(404);
    expect((await fail(jobFor(q.id, "k", "WS1", "C3")))?.status).toBe(404);
    expect(state()).toBe(before);
  });
});

describe("F46 financial protection", () => {
  it("successful acceptance creates exactly one job, one RESERVE and the exact balance move", async () => {
    const q = await quoteFor();
    const job = await jobFor(q.id, "k");
    expect(world.jobs.map((j) => j.id)).toEqual([job.id]);
    expect(world.ledger).toHaveLength(1);
    expect(world.ledger[0]).toMatchObject({ type: "RESERVE", amount: q.estimatedCredits, jobId: job.id, quoteId: q.id });
    expect(bal()).toMatchObject({ availableCredits: 1_000_000 - q.estimatedCredits, reservedCredits: q.estimatedCredits });
  });

  it("replay creates no additional reservation or ledger entry", async () => {
    const q = await quoteFor();
    await jobFor(q.id, "k");
    const before = state();
    await jobFor(q.id, "k");
    expect(state()).toBe(before);
  });

  it("an active-job conflict (a different request for the same lesson) leaves financial state unchanged", async () => {
    const q1 = await quoteFor();
    await jobFor(q1.id, "a");
    const q2 = await quoteFor();
    const before = state();
    const e = await fail(jobFor(q2.id, "b"));
    expect(codeOf(e)).toEqual([409, "ACTIVE_JOB_EXISTS"]);
    expect(state()).toBe(before);
  });

  it("the active-job decision is also made under the Course lock BEFORE anything is reserved (the index stays the final authority)", async () => {
    const q1 = await quoteFor();
    await jobFor(q1.id, "a");
    const q2 = await quoteFor();
    const before = state();
    // the pre-transaction D6 read misses (as if this request lost the race after it ran); the locked re-check must still refuse before the reservation
    world.hideActiveFromPrecheck = false;
    let calls = 0;
    const r = wrap(db().generationJob, "findFirst", async (a, orig) => {
      if (a.where.stage === "slide_plan" && a.where.targetId !== undefined && ++calls === 1) return null; // only the pre-transaction read is blinded
      return orig(a);
    });
    let e: Any;
    try {
      e = await fail(jobFor(q2.id, "b"));
    } finally {
      r();
    }
    expect(calls).toBe(2);
    expect(codeOf(e)).toEqual([409, "ACTIVE_JOB_EXISTS"]);
    expect(state()).toBe(before);
    expect(world.events.filter((x) => x === "reserve")).toHaveLength(1); // only the first job ever reserved
  });

  it("F74 companion: a same-key winner that commits BEFORE the Course lock is returned by the LOCKED replay re-check as a replay: no reservation, no job insert, no rollback, and the balance is exactly the winner's", async () => {
    const q = await quoteFor();
    const { slidePlanBoundIdempotencyKey } = await gwP;
    const frozen = world.quotes[0]!.costDriversJson as Any;
    const key = slidePlanBoundIdempotencyKey("L1", frozen.stageInput.scriptFingerprint, "k");
    const restoreHook = wrap(db(), "$transaction", (a, orig) => {
      world.commitExternal(() => {
        world.jobs.push({
          id: "Jwin", external: true, courseId: "C1", stage: "slide_plan", status: "QUEUED", quoteId: q.id, idempotencyKey: key, targetType: "Lesson", targetId: "L1",
          userId: "U1", createdAt: new Date(1), startedAt: null, completedAt: null, errorCode: null, errorMessage: null, actualCreditsUsed: null, attempt: 1,
        });
        world.ledger.push({ id: "Lwin", external: true, workspaceId: "WS1", type: "RESERVE", amount: q.estimatedCredits, jobId: "Jwin", quoteId: q.id });
        bal().availableCredits -= q.estimatedCredits;
        bal().reservedCredits += q.estimatedCredits;
      });
      return orig(a);
    });
    let res: Any;
    try {
      res = await jobFor(q.id, "k");
    } finally {
      restoreHook();
    }
    expect(res.id).toBe("Jwin");
    expect(world.events).not.toContain("reserve");
    expect(world.events).not.toContain("job.create");
    expect(world.events).not.toContain("ROLLBACK");
    expect(world.ledger).toHaveLength(1);
    expect(world.jobs.filter((j) => j.stage === "slide_plan")).toHaveLength(1);
    expect([bal().availableCredits, bal().reservedCredits]).toEqual([1_000_000 - q.estimatedCredits, q.estimatedCredits]);
  });

  it("F74 stand-in guarantee: rolling back the loser keeps an independently committed winner's balance (commitExternal) and still undoes the loser's own reservation", async () => {
    const q = await quoteFor();
    const restoreHook = wrap(db().generationJob, "create", async () => {
      world.commitExternal(() => {
        bal().availableCredits -= 7;
        bal().reservedCredits += 7;
      });
      throw new Error("loser fails after the winner committed");
    });
    let e: Any;
    try {
      e = await fail(jobFor(q.id, "k"));
    } finally {
      restoreHook();
    }
    expect(e?.message).toBe("loser fails after the winner committed");
    expect([bal().availableCredits, bal().reservedCredits]).toEqual([1_000_000 - 7, 7]); // the loser's reservation (q.estimatedCredits) was undone; the winner's 7 survived
  });

  it("a transaction rollback leaves no partial job, reservation or ledger entry", async () => {
    const q = await quoteFor();
    world.failLedgerCreate = true;
    const before = JSON.stringify({ balances: [...world.balances.entries()] });
    const e = await fail(jobFor(q.id, "k"));
    expect(e?.message).toBe("ledger write failed");
    expect(world.jobs).toHaveLength(0);
    expect(world.ledger).toHaveLength(0);
    expect(JSON.stringify({ balances: [...world.balances.entries()] })).toBe(before);
    expect(world.events).toContain("ROLLBACK");
  });

  it("a Course lock timeout becomes the existing 503 INTAKE_BUSY; nothing is written and the quote stays unconsumed", async () => {
    const q = await quoteFor();
    const before = state();
    const lockTimeout = Object.assign(new Error("canceling statement due to lock timeout"), { name: "PrismaClientKnownRequestError", code: "P2010", meta: { code: "55P03" } });
    const r = wrap(db(), "$transaction", (_a, orig) =>
      orig(async () => {
        throw lockTimeout;
      }),
    );
    let e: Any;
    try {
      e = await fail(jobFor(q.id, "k"));
    } finally {
      r();
    }
    expect(codeOf(e)).toEqual([503, "INTAKE_BUSY"]);
    expect(state()).toBe(before);
    // the same quote can still be consumed by the retry
    expect((await jobFor(q.id, "k")).status).toBe("queued");
  });

  it("a Course that disappears under the lock is a 404 and nothing is created", async () => {
    const q = await quoteFor();
    const before = state();
    const r = wrap(db(), "$transaction", (a, orig) => {
      world.courses.splice(0, world.courses.length, ...world.courses.filter((c) => c.id !== "C1"));
      return orig(a);
    });
    let e: Any;
    try {
      e = await fail(jobFor(q.id, "k"));
    } finally {
      r();
    }
    expect(e?.status).toBe(404);
    expect(state()).toBe(before);
  });
});

describe("F46 source guarantees (lock order and untouched contracts)", () => {
  const gen = stripComments(src("modules/generation/slidePlanGeneration.ts"));
  const svc = stripComments(src("modules/generation/generation.service.ts"));
  const txBody = gen.slice(gen.indexOf("(db as TxRunner).$transaction"), gen.lastIndexOf("} catch (err) {"));
  const quoteFn = svc.slice(svc.indexOf("export async function createGenerationQuote("), svc.indexOf("async function findExistingJobByIdempotencyKey("));

  it("acceptance transaction order: Course lock -> locked replay -> consumed quote -> archive -> ScriptVersion SHARE -> Lesson SHARE -> script re-verification -> active job -> reservation -> job -> ledger", () => {
    const order = [
      "lockAndReadOwnedCourse(tx",
      "courseId_stage_idempotencyKey",
      "already been used",
      "isCourseArchived(course)",
      'FROM "ScriptVersion"',
      'FROM "Lesson"',
      "verifyScriptUnchanged(tx",
      "activeJobExists()",
      "reserveCredits(tx",
      "tx.generationJob.create",
      "recordReserveEntry(tx",
    ].map((m) => txBody.indexOf(m));
    expect(order.every((i) => i > -1)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it("the acceptance transaction runs in the shared intake transaction options and the Course lock is its FIRST statement (no other query precedes it)", () => {
    expect(gen).toContain("INTAKE_TRANSACTION_OPTIONS");
    const firstStatement = txBody.slice(txBody.indexOf("{") + 1).trimStart();
    expect(firstStatement.startsWith("await lockAndReadOwnedCourse(tx")).toBe(true);
  });

  it("quote creation order. slide_plan: estimate OUTSIDE the lock -> Course lock -> archive -> basis revalidation -> quote write (no early archive refusal); generic: early archive refusal -> estimate -> Course lock -> archive -> validation -> write; no credit, ledger, job or provider reference inside", () => {
    const slide = quoteFn.slice(quoteFn.indexOf("if (stage === SLIDE_PLAN_GENERATION_STAGE) {"), quoteFn.indexOf("return toWireQuote(slideQuote);"));
    const order = ["estimateCreditsForStage(", "withIntakeTransaction(prisma", "lockAndReadOwnedCourse(tx", "isCourseArchived(course)", "assertSlidePlanQuoteBasisCurrent(tx", "tx.generationQuote.create"].map((m) => slide.indexOf(m));
    expect(order.every((i) => i > -1)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    // F71/F75: the two branches are verified INDEPENDENTLY. The non-authoritative early refusal belongs to the GENERIC branch only and precedes ITS estimate; the Slide Plan branch has NO early archive
    // refusal (input, resolution and availability errors come first) and decides archive solely under the Course lock, after its estimate and before basis revalidation and the quote write.
    const slideEnd = quoteFn.indexOf("return toWireQuote(slideQuote);");
    const generic = quoteFn.slice(slideEnd);
    expect(slide).not.toContain("isCourseArchived(owned)");
    expect(quoteFn.slice(0, quoteFn.indexOf("if (stage === SLIDE_PLAN_GENERATION_STAGE) {"))).not.toContain("isCourseArchived(owned)");
    const gArchived = generic.indexOf("isCourseArchived(owned)");
    const gEstimate = generic.indexOf("estimateCreditsForStage(");
    expect(gArchived).toBeGreaterThan(-1);
    expect(gEstimate).toBeGreaterThan(-1);
    expect(gArchived).toBeLessThan(gEstimate);
    expect(generic.indexOf("lockAndReadOwnedCourse(tx")).toBeGreaterThan(gEstimate);
    expect(generic.indexOf("assertGenericCreationValid(tx")).toBeGreaterThan(generic.indexOf("isCourseArchived(course)"));
    const inTx = slide.slice(slide.indexOf("withIntakeTransaction(prisma"));
    expect(inTx).not.toMatch(/reserveCredits|recordReserveEntry|generationJob|creditLedger|aiProviders|\.generate\(/);
  });

  it("the replay lookup, effective key, expiry check (in the caller), quote consumption, SNAPSHOT_CHANGED and the generic path are untouched", () => {
    expect(gen).toContain("slidePlanBoundIdempotencyKey(snap.lessonId, snap.stageInput.scriptFingerprint, p.clientRequestId)");
    expect(gen.indexOf("if (existing) return { job: existing, replayed: true };")).toBeLessThan(gen.indexOf("isCourseArchived(early)"));
    const caller = svc.slice(svc.indexOf("export async function createGenerationJob("));
    expect(caller.indexOf("has expired")).toBeLessThan(caller.indexOf("createSlidePlanJob("));
    expect(gen).not.toMatch(/briefAnalysisActiveJob|ACTIVE_BRIEF_ANALYSIS/);
    expect(gen).not.toMatch(/providerSpend|aiProviders|fetch\(/);
  });

  it("the new exports exist and the quote revalidator reuses the SAME approved-script resolver as the build", async () => {
    const gw = await gwP;
    expect(typeof gw.assertSlidePlanQuoteBasisCurrent).toBe("function");
    expect(gen.slice(gen.indexOf("export async function assertSlidePlanQuoteBasisCurrent"))).toContain("resolveApprovedScript(db, courseId, si.lessonId)");
  });
});
