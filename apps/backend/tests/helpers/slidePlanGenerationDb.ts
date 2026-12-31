import { mockApprovedScript } from "../../src/lib/slides/mockSlidePlanner";

/**
 * A4-R3-4A. A small in-memory stand-in for the parts of Prisma that slide_plan quote/job creation, billing, cancellation
 * and the worker's failure path touch. It models: unique constraints (quoteId, the idempotency triple, and the D6
 * partial unique index), atomic credit reservation, ledger entries, interactive-transaction ROLLBACK (state is restored
 * when the callback throws), and an event log that records lock statements and writes in order.
 *
 * It is NOT PostgreSQL. It runs statements sequentially, so it cannot prove any concurrency guarantee; the opt-in
 * real-PostgreSQL suite does that. Hooks let a test force the interleavings that matter (losing a race at the index).
 */
export type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

export class FakeUnique extends Error {
  code = "P2002";
  meta: { target?: unknown };
  constructor(target: unknown) {
    super(`Unique constraint failed on the fields: (${JSON.stringify(target)})`);
    this.meta = { target };
  }
}

const ACTIVE = ["QUEUED", "RUNNING", "CANCEL_REQUESTED", "PAUSED_FOR_CREDITS"];

export function makeWorld() {
  return {
    courses: [] as Row[],
    lessons: [] as Row[],
    scripts: [] as Row[],
    quotes: [] as Row[],
    jobs: [] as Row[],
    /** SlidePlanVersion rows (A4-R3-4B worker tests run the real R3-3 persistence against this stand-in). */
    plans: [] as Row[],
    balances: new Map<string, { workspaceId: string; availableCredits: number; reservedCredits: number }>(),
    ledger: [] as Row[],
    events: [] as string[],
    seq: 0,
    /** The D6 pre-check query returns nothing (as if this request lost the race after it ran). */
    hideActiveFromPrecheck: false,
    /** The next generationJob.create throws this P2002 target instead of inserting. */
    forceUnique: null as null | { target: unknown },
    failLedgerCreate: false,
    /** When true, failLedgerCreate clears itself after the first failure (so the failure path can run). */
    failLedgerOnce: false,
    /** Models whether the partial unique index exists (the migration applied). */
    activeIndex: true,
    /** R3-4C.5B.3: compensations run when a transaction rolls back (a model outside the world, e.g. the spend attempts, registers its undo here). */
    undo: [] as Array<() => void>,
    /** The options each `$transaction` call received (undefined when none were passed). */
    txOptions: [] as unknown[],
    /** The next transaction commits and THEN throws (a connection error after the commit). */
    commitThenThrow: false,
    /** The commit-witness read (job row lock + plan count) throws. */
    witnessThrows: false,
    /** Runs inside generationJob.update when a TERMINAL field (completedAt) is written; may throw or advance a test clock. */
    beforeTerminalUpdate: null as null | (() => void),
    /**
     * F46 / F74. Applies `fn` as an INDEPENDENTLY COMMITTED writer (another session whose transaction committed while the transaction under test is open). Any change `fn` makes to a credit
     * balance is added to the open transaction's rollback snapshot as a DELTA, so rolling the transaction back restores the balance AS THE COMMITTED WINNER LEFT IT, exactly as PostgreSQL does
     * (the loser's own writes are undone, the winner's committed reservation is not). Jobs / ledger rows are marked `external: true` by the caller as before. Outside a transaction it just runs `fn`.
     */
    commitExternal: ((fn: () => void) => fn()) as (fn: () => void) => void,
    /** F70. The transaction-local lock_timeout the stand-in reports for `current_setting('lock_timeout')` (a PostgreSQL text value such as "0" or "2500ms"). */
    previousLockTimeout: "0" as string,
    /** F70. Every value passed to set_config('lock_timeout', ...) in order: the bounded Course-lock timeout, then the exact restoration. */
    lockTimeoutSets: [] as string[],
    /** F70. When set, the next `times` Course FOR KEY SHARE statements throw `error()` (e.g. a PostgreSQL 55P03 as Prisma surfaces it) instead of returning the row. */
    courseLockFailure: null as null | { times: number; error: () => Error },
    /** F70. Runs when a Course FOR KEY SHARE statement is issued, BEFORE it answers: models a concurrent writer that committed while this transaction waited for the Course lock. */
    onCourseLock: null as null | (() => void),
  };
}
export type World = ReturnType<typeof makeWorld>;

export function resetWorld(w: World): void {
  w.courses.length = 0;
  w.lessons.length = 0;
  w.scripts.length = 0;
  w.quotes.length = 0;
  w.jobs.length = 0;
  w.plans.length = 0;
  w.balances.clear();
  w.ledger.length = 0;
  w.events.length = 0;
  w.seq = 0;
  w.hideActiveFromPrecheck = false;
  w.forceUnique = null;
  w.failLedgerCreate = false;
  w.failLedgerOnce = false;
  w.activeIndex = true;
  w.undo.length = 0;
  w.txOptions.length = 0;
  w.commitThenThrow = false;
  w.witnessThrows = false;
  w.beforeTerminalUpdate = null;
  w.previousLockTimeout = "0";
  w.lockTimeoutSets.length = 0;
  w.courseLockFailure = null;
  w.onCourseLock = null;
}

export const SCRIPT_SECTIONS = mockApprovedScript().sections;

export function seedWorld(w: World, credits = 1_000_000) {
  w.courses.push(
    { id: "C1", workspaceId: "WS1", title: "c1" },
    { id: "C3", workspaceId: "WS1", title: "c3 (same workspace, other course)" },
    { id: "C2", workspaceId: "WS2", title: "c2 (other workspace)" },
  );
  w.balances.set("WS1", { workspaceId: "WS1", availableCredits: credits, reservedCredits: 0 });
  w.balances.set("WS2", { workspaceId: "WS2", availableCredits: credits, reservedCredits: 0 });
  const script = (id: string, lessonId: string, courseId: string, status = "APPROVED") =>
    w.scripts.push({ id, lessonId, courseId, status, contentJson: { sections: JSON.parse(JSON.stringify(SCRIPT_SECTIONS)) } });
  w.lessons.push(
    { id: "L1", courseId: "C1", approvedScriptVersionId: "S1" },
    { id: "L2", courseId: "C1", approvedScriptVersionId: "S2" },
    { id: "LX", courseId: "C3", approvedScriptVersionId: "SX" },
    { id: "LN", courseId: "C1", approvedScriptVersionId: null },
  );
  script("S1", "L1", "C1");
  script("S2", "L2", "C1");
  script("SX", "LX", "C3");
  return w;
}

function matches(row: Row, whereIn: Row): boolean {
  // R3-4D.2A.1: the accepted R3-4D.1 stale-recovery queries use `AND` (ownership fence + staleness) and `OR` (keyset resume); without them
  // every such WHERE matched nothing and recovery through this stand-in was silently skipped.
  const { AND, OR, NOT, ...where } = whereIn as Row;
  if (AND !== undefined && !(AND as Row[]).every((w2) => matches(row, w2))) return false;
  // Prisma `NOT`: the row is excluded when it matches ANY listed condition (a single object is a list of one). Kept generic (unknown keys still never match).
  if (NOT !== undefined && (Array.isArray(NOT) ? (NOT as Row[]) : [NOT as Row]).some((w2) => matches(row, w2))) return false;
  if (OR !== undefined && !(OR as Row[]).some((w2) => matches(row, w2))) return false;
  for (const [k, v] of Object.entries(where)) {
    if (v && typeof v === "object" && !(v instanceof Date)) {
      if ("is" in v) {
        // Relation filter `{ is: {...} }`: this stand-in has no BriefAnalysisResultCheckpoint rows, so the (optional) related row is absent and `is: {...}` never
        // matches (PostgreSQL / Prisma: `is` on a missing optional relation is false), while `is: null` matches exactly the ABSENT relation.
        const related = row[k] as Row | null | undefined;
        const isFilter = (v as { is: Row | null }).is;
        if (isFilter === null) {
          if (related != null) return false;
        } else if (related == null || !matches(related, isFilter)) return false;
      } else if ("in" in v) {
        if (!(v as { in: unknown[] }).in.includes(row[k])) return false;
      } else if ("gte" in v) {
        if (!(row[k] >= (v as { gte: number }).gte)) return false;
      } else if ("lt" in v) {
        if (!(row[k] != null && row[k] < (v as { lt: number }).lt)) return false;
      } else if ("lte" in v) {
        if (!(row[k] != null && row[k] <= (v as { lte: number }).lte)) return false;
      } else if ("gt" in v) {
        if (!(row[k] != null && row[k] > (v as { gt: number }).gt)) return false;
      } else if ("not" in v) {
        if (row[k] === (v as { not: unknown }).not) return false;
      } else return false;
    } else if (v instanceof Date) {
      // R3-4C.5B: like PostgreSQL, Dates compare by VALUE (the ownership fence matches on claimedAt)
      if (!(row[k] instanceof Date) || row[k].getTime() !== v.getTime()) return false;
    } else if (row[k] !== v) return false;
  }
  return true;
}
const num = (cur: number, op: unknown): number =>
  typeof op === "number"
    ? op
    : cur + ((op as { increment?: number }).increment ?? 0) - ((op as { decrement?: number }).decrement ?? 0);

/** The client the code under test receives; also installed as `globalThis.prisma` before lib/prisma is imported. */
export function makeDb(w: World): any /* eslint-disable-line @typescript-eslint/no-explicit-any */ {
  const find = (rows: Row[], where: Row) => rows.find((r) => matches(r, where)) ?? null;
  let activeSaved: { balances: [string, { availableCredits: number; reservedCredits: number }][] } | null = null;
  w.commitExternal = (fn) => {
    const before = new Map([...w.balances].map(([k, v]) => [k, { availableCredits: v.availableCredits, reservedCredits: v.reservedCredits }]));
    fn();
    if (!activeSaved) return;
    for (const [k, now] of w.balances) {
      const was = before.get(k);
      const snap = activeSaved.balances.find(([sk]) => sk === k);
      if (!was || !snap) continue;
      snap[1].availableCredits += now.availableCredits - was.availableCredits;
      snap[1].reservedCredits += now.reservedCredits - was.reservedCredits;
    }
  };
  const db: Row = {
    course: {
      findFirst: async (a: { where: Row }) => find(w.courses, a.where),
      // R3-4D.2: the shared reservation validation reads the course's workspace inside the cancellation transaction.
      findUnique: async (a: { where: Row }) => find(w.courses, a.where),
    },
    lesson: {
      findUnique: async (a: { where: Row }) => find(w.lessons, a.where),
      update: async (a: { where: Row; data: Row }) => {
        const r = find(w.lessons, a.where);
        if (!r) throw new Error("not found");
        for (const [k, v] of Object.entries(a.data)) r[k] = num(typeof r[k] === "number" ? r[k] : 0, v);
        return r;
      },
    },
    slidePlanVersion: {
      findUnique: async (a: { where: Row }) => find(w.plans, a.where),
      create: async (a: { data: Row }) => {
        if (w.plans.some((p) => p.generationJobId && p.generationJobId === a.data.generationJobId)) throw new FakeUnique(["generationJobId"]);
        const row = { id: `P${++w.seq}`, createdAt: new Date(), ...a.data };
        w.plans.push(row);
        w.events.push("plan.create");
        return row;
      },
    },
    scriptVersion: { findUnique: async (a: { where: Row }) => find(w.scripts, a.where) },
    generationQuote: {
      create: async (a: { data: Row }) => {
        const row = { id: `Q${++w.seq}`, createdAt: new Date(), ...a.data };
        w.quotes.push(row);
        return row;
      },
      findUnique: async (a: { where: Row }) => find(w.quotes, a.where),
      findUniqueOrThrow: async (a: { where: Row }) => {
        const r = find(w.quotes, a.where);
        if (!r) throw new Error("not found");
        return r;
      },
    },
    generationJob: {
      findUnique: async (a: { where: Row }) => {
        const k = a.where.courseId_stage_idempotencyKey as Row | undefined;
        return k
          ? (w.jobs.find((j) => j.courseId === k.courseId && j.stage === k.stage && j.idempotencyKey === k.idempotencyKey) ?? null)
          : find(w.jobs, a.where);
      },
      findFirst: async (a: { where: Row }) => {
        const isActiveQuery = a.where.stage === "slide_plan" && a.where.targetId !== undefined;
        if (isActiveQuery && w.hideActiveFromPrecheck) return null;
        return find(w.jobs, a.where);
      },
      findMany: async (a: { where: Row; take?: number }) =>
        w.jobs.filter((j) => matches(j, a.where)).sort((x, y) => x.createdAt - y.createdAt).slice(0, a.take ?? 1000),
      create: async (a: { data: Row }) => {
        if (w.forceUnique) {
          const t = w.forceUnique.target;
          w.forceUnique = null;
          throw new FakeUnique(t);
        }
        const d = a.data;
        if (w.jobs.some((j) => j.quoteId === d.quoteId)) throw new FakeUnique(["quoteId"]);
        if (w.jobs.some((j) => j.courseId === d.courseId && j.stage === d.stage && j.idempotencyKey === d.idempotencyKey))
          throw new FakeUnique(["courseId", "stage", "idempotencyKey"]);
        if (
          w.activeIndex &&
          d.stage === "slide_plan" &&
          d.targetType === "Lesson" &&
          d.targetId &&
          ACTIVE.includes(d.status ?? "QUEUED") &&
          w.jobs.some((j) => j.stage === "slide_plan" && j.targetType === "Lesson" && j.targetId === d.targetId && ACTIVE.includes(j.status))
        )
          throw new FakeUnique(["targetId"]);
        const row: Row = {
          id: `J${++w.seq}`,
          attempt: 1,
          status: "QUEUED",
          createdAt: new Date(w.seq),
          startedAt: null,
          claimedAt: null,
          lockedBy: null,
          completedAt: null,
          errorCode: null,
          errorMessage: null,
          actualCreditsUsed: null,
          resultPayloadJson: null,
          usageMetadataJson: null,
          targetType: null,
          targetId: null,
          ...d,
        };
        w.jobs.push(row);
        w.events.push("job.create");
        return row;
      },
      updateMany: async (a: { where: Row; data: Row }) => {
        const rows = w.jobs.filter((j) => matches(j, a.where));
        for (const r of rows) Object.assign(r, a.data);
        if (a.data.status === "SUCCEEDED") w.events.push("job.fence"); // F70: the worker's publication ownership fence (its first write); recorded so tests can prove the Course lock precedes it
        return { count: rows.length };
      },
      update: async (a: { where: Row; data: Row }) => {
        const r = find(w.jobs, a.where);
        if (!r) throw new Error("not found");
        if (w.beforeTerminalUpdate && a.data.completedAt) { const hook = w.beforeTerminalUpdate; w.beforeTerminalUpdate = null; hook(); }
        Object.assign(r, a.data);
        return r;
      },
    },
    // P2.2: this stand-in models no brief_analysis checkpoints (slide_plan only); the worker's brief_analysis claim / guard queries see none.
    briefAnalysisResultCheckpoint: { count: async () => 0 },
    workspaceCreditBalance: {
      findUnique: async (a: { where: Row }) => w.balances.get(a.where.workspaceId) ?? null,
      updateMany: async (a: { where: { workspaceId: string; availableCredits?: { gte: number }; reservedCredits?: { gte: number } }; data: Row }) => {
        const b = w.balances.get(a.where.workspaceId);
        if (!b) return { count: 0 };
        if (a.where.availableCredits && b.availableCredits < a.where.availableCredits.gte) return { count: 0 };
        // R3-4D.2: the guarded release (releaseValidatedReservation) conditions on reservedCredits instead.
        if (a.where.reservedCredits && b.reservedCredits < a.where.reservedCredits.gte) return { count: 0 };
        b.availableCredits = num(b.availableCredits, a.data.availableCredits);
        b.reservedCredits = num(b.reservedCredits, a.data.reservedCredits);
        w.events.push(a.where.reservedCredits ? "release" : "reserve");
        return { count: 1 };
      },
      update: async (a: { where: Row; data: Row }) => {
        const b = w.balances.get(a.where.workspaceId);
        if (!b) throw new Error("no balance");
        b.availableCredits = num(b.availableCredits, a.data.availableCredits);
        b.reservedCredits = num(b.reservedCredits, a.data.reservedCredits);
        return b;
      },
    },
    creditLedgerEntry: {
      findFirst: async (a: { where: Row }) => find(w.ledger, a.where),
      findMany: async (a: { where: Row }) => w.ledger.filter((l) => matches(l, a.where)),
      create: async (a: { data: Row }) => {
        if (w.failLedgerCreate) {
          if (w.failLedgerOnce) w.failLedgerCreate = false;
          throw new Error("ledger write failed");
        }
        const row = { id: `E${++w.seq}`, ...a.data };
        w.ledger.push(row);
        w.events.push(`ledger.${a.data.type}`);
        return row;
      },
    },
    $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      // A.4B.3-Fix4 (F33): the generic quote / job paths now take the Course lock (courses.intakeLock.ts lockCourseForWrite:
      // `SELECT id FROM "Course" WHERE id = ${courseId} AND "workspaceId" = ${workspaceId} FOR NO KEY UPDATE`). Model the REAL condition: exactly the
      // owned course row is returned (one row), a missing course or another workspace's course returns none (=> 404), never unconditional success.
      // F70 / D57-D59: the Course-first PUBLICATION lock (slidePlanPublicationLock.ts). The previous transaction-local lock_timeout is read as "0" and restored by a set_config; the
      // Course statement is modelled by condition (owned course -> one row, otherwise none) and recorded as its own event.
      if (/current_setting\('lock_timeout'\)/.test(strings.join("?"))) {
        w.events.push("lock_timeout.read");
        return [{ v: w.previousLockTimeout }];
      }
      if (/FROM "Course"[^]*FOR KEY SHARE/.test(strings.join("?"))) {
        w.events.push("lock:Course:FOR KEY SHARE");
        w.onCourseLock?.();
        if (w.courseLockFailure) {
          const f = w.courseLockFailure;
          if (f.times > 0) {
            f.times -= 1;
            throw f.error();
          }
        }
        return w.courses.filter((c) => c.id === values[0] && c.workspaceId === values[1]).map((c) => ({ id: c.id }));
      }
      if (/FROM "Course"[^]*FOR NO KEY UPDATE/.test(strings.join("?"))) {
        w.events.push("lock:Course:FOR NO KEY UPDATE");
        return w.courses.filter((c) => c.id === values[0] && c.workspaceId === values[1]).map((c) => ({ id: c.id }));
      }
      const m = /FROM "(\w+)"[^]*?(FOR (?:SHARE|UPDATE))/.exec(strings.join("?"));
      w.events.push(`lock:${m?.[1] ?? "?"}:${m?.[2] ?? "?"}`);
      const text = strings.join("?");
      if (/set_config\('lock_timeout'/.test(text)) w.lockTimeoutSets.push(String(values[0]));
      if (/set_config/.test(text)) return [];
      if (m?.[1] === "GenerationJob" && /"lockedBy"/.test(text) && !/xmin/.test(text)) {
        // R3-4C.5B.3 commit witness: the job row (taken FOR UPDATE) as a read.
        if (w.witnessThrows) throw new Error("witness read failed");
        const j = w.jobs.find((x) => x.id === values[0]);
        return j ? [{ status: j.status, lockedBy: j.lockedBy ?? null, claimedAt: j.claimedAt ?? null }] : [];
      }
      if (/FROM "SlidePlanVersion" WHERE "generationJobId"/.test(text)) {
        if (w.witnessThrows) throw new Error("witness read failed");
        return [{ n: w.plans.filter((p) => p.generationJobId === values[0]).length }];
      }
      if (m?.[1] === "GenerationJob" && /xmin/.test(strings.join("?"))) {
        // Models R3-3's xmin probe: "written by THIS transaction" == the worker's claim wrote SUCCEEDED and has not set completedAt.
        const j = w.jobs.find((x) => x.id === values[0]);
        return [{ owned: !!j && j.status === "SUCCEEDED" && j.completedAt === null }];
      }
      return [];
    },
    $transaction: async (fn: (tx: unknown) => Promise<unknown>, ...rest: unknown[]) => {
      w.txOptions.push(rest[0]);
      w.undo.length = 0;
      const saved = structuredClone({
        jobs: w.jobs,
        plans: w.plans,
        lessons: w.lessons,
        ledger: w.ledger,
        balances: [...w.balances.entries()],
      });
      activeSaved = saved as unknown as NonNullable<typeof activeSaved>;
      const savedJobIds = new Set(saved.jobs.map((j: Row) => j.id));
      const savedLedgerIds = new Set(saved.ledger.map((l: Row) => l.id));
      try {
        // F77 (Fix5): every transaction gets its OWN client identity, like Prisma's interactive transaction client. Handing the SAME object to every transaction let a lock marker recorded
        // for one transaction (WeakMap keyed by the transaction client) authorise every later one, so the caller-lock contract looked satisfied when it was not.
        const done = await fn(new Proxy(db as object, {}));
        w.undo.length = 0; // committed: the compensations are dropped
        if (w.commitThenThrow) {
          w.commitThenThrow = false;
          throw Object.assign(new Error("connection lost after commit"), { afterCommit: true });
        }
        return done;
      } catch (e) {
        if ((e as { afterCommit?: boolean }).afterCommit) throw e; // the transaction DID commit: nothing is rolled back
        for (const u of w.undo.splice(0).reverse()) u();
        // Roll back what THIS transaction did. Rows flagged `external` were committed by a concurrent transaction
        // (a test hook) and, as in PostgreSQL, survive this rollback.
        const keptJobs = w.jobs.filter((j) => j.external || savedJobIds.has(j.id));
        for (const j of keptJobs) {
          const before = saved.jobs.find((s: Row) => s.id === j.id);
          if (before && !j.external) Object.assign(j, before);
        }
        w.jobs.splice(0, w.jobs.length, ...keptJobs);
        w.ledger.splice(0, w.ledger.length, ...w.ledger.filter((l) => l.external || savedLedgerIds.has(l.id)));
        w.plans.splice(0, w.plans.length, ...saved.plans);
        for (const l of w.lessons) Object.assign(l, saved.lessons.find((x: Row) => x.id === l.id));
        w.balances.clear();
        for (const [k, v] of saved.balances) w.balances.set(k, v);
        w.events.push("ROLLBACK");
        throw e;
      } finally {
        activeSaved = null;
      }
    },
  };
  return db;
}
