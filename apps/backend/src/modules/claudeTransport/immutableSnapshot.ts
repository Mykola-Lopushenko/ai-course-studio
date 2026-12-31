import { types } from "node:util";

/**
 * A4-R3-4C.4B. Fail-closed immutable snapshot of UNTRUSTED request content. PURE; no SDK, no I/O.
 *
 * Chosen approach: a manual descriptor-based deep copy (NOT structuredClone, which is not claimed to reject getters or
 * proxies). Every property is read through `Object.getOwnPropertyDescriptor` and only DATA descriptors are accepted, so no
 * getter can ever execute. Proxies are rejected up front with `util.types.isProxy` BEFORE any trap could run. Accepted: JSON
 * values only (null, boolean, finite number, string, plain arrays, plain objects with Object.prototype or null prototype,
 * string keys only). Rejected: accessors, proxies, symbols/symbol keys, bigint, undefined, functions, class instances, sparse arrays,
 * non-finite numbers, cycles, excess depth or node count, and `__proto__` own keys. The result is deeply frozen and shares
 * nothing with the input.
 */
export const SNAPSHOT_MAX_DEPTH = 32;
export const SNAPSHOT_MAX_NODES = 20_000;

export class SnapshotRejectedError extends Error {
  constructor(public readonly reason: string) {
    super(`snapshot rejected: ${reason}`);
    this.name = "SnapshotRejectedError";
  }
}

export interface SnapshotOptions {
  /** Authorized bindings carry a bigint ceiling; the fingerprint format serializes it as a decimal string. Default false. */
  allowBigInt?: boolean;
}
export function snapshotJsonValue(input: unknown, options: SnapshotOptions = {}): unknown {
  let nodes = 0;
  const active = new Set<object>();
  const walk = (v: unknown, depth: number): unknown => {
    if (++nodes > SNAPSHOT_MAX_NODES) throw new SnapshotRejectedError("too-many-nodes");
    if (depth > SNAPSHOT_MAX_DEPTH) throw new SnapshotRejectedError("too-deep");
    if (v === null || typeof v === "boolean" || typeof v === "string") return v;
    if (typeof v === "number") {
      if (!Number.isFinite(v)) throw new SnapshotRejectedError("non-finite-number");
      return v;
    }
    if (typeof v === "bigint" && options.allowBigInt === true) return v;
    if (typeof v !== "object") throw new SnapshotRejectedError(`unsupported-${typeof v}`);
    if (types.isProxy(v)) throw new SnapshotRejectedError("proxy");
    if (active.has(v)) throw new SnapshotRejectedError("cycle");
    active.add(v);
    try {
      if (Array.isArray(v)) {
        if (Object.getPrototypeOf(v) !== Array.prototype) throw new SnapshotRejectedError("non-plain-array");
        const keys = Reflect.ownKeys(v);
        const out: unknown[] = [];
        const len = v.length;
        if (keys.length !== len + 1) throw new SnapshotRejectedError("sparse-or-extra-array-keys");
        for (let i = 0; i < len; i++) {
          const d = Object.getOwnPropertyDescriptor(v, String(i));
          if (!d || !("value" in d)) throw new SnapshotRejectedError("accessor-or-hole");
          if (!d.enumerable) throw new SnapshotRejectedError("non-enumerable");
          out.push(walk(d.value, depth + 1));
        }
        return Object.freeze(out);
      }
      const proto = Object.getPrototypeOf(v);
      if (proto !== Object.prototype && proto !== null) throw new SnapshotRejectedError("non-plain-object");
      const out: Record<string, unknown> = Object.create(null);
      for (const k of Reflect.ownKeys(v)) {
        if (typeof k === "symbol") throw new SnapshotRejectedError("symbol-key");
        if (k === "__proto__") throw new SnapshotRejectedError("proto-key");
        const d = Object.getOwnPropertyDescriptor(v, k);
        if (!d || !("value" in d)) throw new SnapshotRejectedError("accessor");
        if (!d.enumerable) throw new SnapshotRejectedError("non-enumerable");
        out[k] = walk(d.value, depth + 1);
      }
      return Object.freeze(out);
    } finally {
      active.delete(v);
    }
  };
  return walk(input, 0);
}
