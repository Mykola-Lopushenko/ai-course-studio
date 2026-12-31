/* eslint-disable @typescript-eslint/no-explicit-any */
import { prisma as fake } from "./fake-prisma";

/**
 * A.4B.2 test-only. Wraps the fake Prisma client in the shape the Course-locked writers accept (`$transaction` + models) and RECORDS the order of
 * (a) the two statements of the Course lock protocol and (b) every model call made through the transaction client or the top-level client.
 * It can inject: a lock timeout (55P03), loss of ownership at lock time (the locked SELECT returns no row), a failure of one named call, and an
 * AMBIGUOUS commit (connection error after the body committed, or before the body ran).
 *
 * It proves CALL ORDER and error mapping only. The fake has no locks and no isolation, so nothing here proves PostgreSQL locking behaviour
 * (see the opt-in real-PostgreSQL suite for that).
 */
export interface LockSpyOptions {
  lockTimeout?: boolean;
  ownershipLost?: boolean;
  failOn?: string;
  failWith?: unknown;
  /**
   * normal                 - the body runs and commits.
   * ambiguous-after-commit - the body runs and COMMITS, then an error is raised (a lost commit acknowledgement).
   * lost-commit            - the body runs to completion but is ROLLED BACK, then an error is raised (the commit did not happen; the caller cannot know).
   * ambiguous-before-run   - the error is raised before the body ever runs (the transaction never started).
   */
  commit?: "normal" | "ambiguous-after-commit" | "lost-commit" | "ambiguous-before-run";
  /** The error raised for the commit modes above (default: a dropped connection). */
  commitError?: unknown;
  failTopLevel?: string;
}

export const lockTimeoutError = () =>
  Object.assign(new Error("canceling statement due to lock timeout"), { name: "PrismaClientUnknownRequestError", code: "P2010", meta: { code: "55P03" } });
export const knownRequestError = (code: string) => Object.assign(new Error(`known request error ${code}`), { name: "PrismaClientKnownRequestError", code });
export const connectionDropped = () => Object.assign(new Error("Connection terminated unexpectedly"), { name: "PrismaClientUnknownRequestError" });

export function lockSpy(opts: LockSpyOptions = {}) {
  const events: string[] = [];
  const wrap = (prefix: string, name: string, model: any, failOn?: string) =>
    new Proxy(model, {
      get(target, key) {
        const value = target[key];
        if (typeof value !== "function") return value;
        return async (...args: unknown[]) => {
          const label = `${prefix}${name}.${String(key)}`;
          events.push(label);
          if (failOn && failOn === label) throw opts.failWith ?? new Error(`injected failure at ${label}`);
          return value.apply(target, args);
        };
      },
    });
  const tx: any = new Proxy(fake as any, {
    get(target, key) {
      if (key === "$queryRaw") {
        return async (strings: TemplateStringsArray, ...values: unknown[]) => {
          const text = strings.join("?");
          if (/set_config\(\s*'lock_timeout'/.test(text)) {
            events.push("lock_timeout");
            return target.$queryRaw(strings, ...values);
          }
          if (/FROM "Course"/.test(text) && /FOR NO KEY UPDATE/.test(text)) {
            events.push("course.lock");
            if (opts.lockTimeout) throw lockTimeoutError();
            if (opts.ownershipLost) return [];
            return target.$queryRaw(strings, ...values);
          }
          return target.$queryRaw(strings, ...values);
        };
      }
      if (typeof key === "string" && ["sourceMaterial", "artifact", "course", "generationJob", "lesson"].includes(key)) return wrap("tx:", key, target[key], opts.failOn);
      return target[key];
    },
  });
  const db: any = {
    $transaction: async (fn: (t: any) => Promise<unknown>) => {
      if (opts.commit === "ambiguous-before-run") throw opts.commitError ?? connectionDropped();
      if (opts.commit === "lost-commit") {
        const marker = new Error("lockSpy rollback marker");
        try {
          await fake.$transaction(async () => {
            await fn(tx);
            throw marker;
          });
        } catch (e) {
          if (e !== marker) throw e;
        }
        throw opts.commitError ?? connectionDropped();
      }
      const result = await fake.$transaction(async () => fn(tx));
      if (opts.commit === "ambiguous-after-commit") throw opts.commitError ?? connectionDropped();
      return result;
    },
    artifact: wrap("db:", "artifact", (fake as any).artifact, opts.failTopLevel),
    sourceMaterial: wrap("db:", "sourceMaterial", (fake as any).sourceMaterial, opts.failTopLevel),
    course: wrap("db:", "course", (fake as any).course, opts.failTopLevel),
  };
  return { db, events };
}
