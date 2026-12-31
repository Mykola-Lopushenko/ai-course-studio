import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  writeSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { findRepoRoots, isPathInside, UnsafeOutputError } from "../experiments/outputPathSafety";

/**
 * Pre-15C Milestone P3B-2B.1 (READINESS ONLY). A durable ONE-SHOT ledger: one file per experiment, created with an
 * exclusive create (`wx`, O_EXCL) BEFORE any dispatch. Creation is the atomic state transition:
 *  - a second process (or a concurrent attempt in the same process) gets EEXIST and must not dispatch;
 *  - a crash after creation and before dispatch leaves the experiment CONSUMED (conservative: never reset);
 *  - a timeout, network failure or refusal does not reset anything, because the provider may have received (and
 *    billed) the request;
 *  - nothing in this module deletes, truncates or rewrites a consumed record.
 *
 * LIMITS (documented, not hidden): exclusive create is reliable on a local NTFS/ext4 disk but is not guaranteed on
 * some network file systems; the directory entry is not fsync'd, so a power loss right after creation could in theory
 * lose the record; and a user who deliberately authors a NEW experiment (different bound values) gets a new id. This
 * ledger cannot provide exactly-once remote execution: only the provider could.
 */
export const LEDGER_VERSION = "p3b2b1-one-shot-ledger-1";
const ID_PATTERN = /^exp-[0-9a-f]{16}$/;

export class OneShotAlreadyConsumedError extends Error {
  constructor() {
    super(
      "this experiment has already been consumed; a new, separately approved experiment is required",
    );
    this.name = "OneShotAlreadyConsumedError";
  }
}

export interface ConsumptionBindings {
  modelId: string;
  scriptFingerprint: string;
  promptFingerprint: string;
  wireSchemaFingerprint: string;
  promptVersion: string;
  maxOutputTokens: number;
  maxEstimatedCostMicroUsd: number;
  maxCalls: number;
}

export interface OneShotLedger {
  readonly stateDir: string;
  isConsumed(experimentId: string): boolean;
  /** Atomically records "dispatch attempted". Throws OneShotAlreadyConsumedError when it already exists. */
  consume(experimentId: string, bindings: ConsumptionBindings, attemptedAt: string): void;
  recordPath(experimentId: string): string;
}

/** The state directory must be absolute, outside the repository (so it can never be committed) and not a symlink. */
export function validateStateDir(stateDir: string, extraForbiddenRoots: string[] = []): string {
  if (typeof stateDir !== "string" || stateDir.trim() === "" || stateDir.includes("\0"))
    throw new UnsafeOutputError("an explicit state directory is required");
  const abs = resolve(stateDir);
  if (abs !== stateDir && resolve(abs) !== abs)
    throw new UnsafeOutputError("invalid state directory");
  for (const root of [...findRepoRoots(), ...extraForbiddenRoots.map((r) => resolve(r))])
    if (isPathInside(abs, root))
      throw new UnsafeOutputError("the state directory must be outside the repository");
  if (existsSync(abs) && lstatSync(abs).isSymbolicLink())
    throw new UnsafeOutputError("the state directory is a symbolic link");
  return abs;
}

export function createOneShotLedger(
  stateDir: string,
  extraForbiddenRoots: string[] = [],
): OneShotLedger {
  const dir = validateStateDir(stateDir, extraForbiddenRoots);
  const pathFor = (id: string): string => {
    if (!ID_PATTERN.test(id)) throw new UnsafeOutputError("invalid experiment id");
    return join(dir, `${id}.consumed.json`);
  };
  return {
    stateDir: dir,
    recordPath: pathFor,
    isConsumed: (id) => existsSync(pathFor(id)),
    consume(id, bindings, attemptedAt) {
      const file = pathFor(id);
      mkdirSync(dir, { recursive: true });
      let fd: number;
      try {
        fd = openSync(file, "wx", 0o600);
      } catch (e) {
        if ((e as { code?: string } | null)?.code === "EEXIST")
          throw new OneShotAlreadyConsumedError();
        throw e;
      }
      try {
        writeSync(
          fd,
          JSON.stringify(
            {
              ledgerVersion: LEDGER_VERSION,
              experimentId: id,
              status: "DISPATCH_ATTEMPTED",
              attemptedAt,
              bindings,
              note: "Written BEFORE dispatch. Never reset automatically. A timeout does not prove the provider did not bill.",
            },
            null,
            2,
          ),
        );
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    },
  };
}
