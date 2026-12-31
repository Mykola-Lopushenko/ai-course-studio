import { createHash } from "node:crypto";

/**
 * A4-R3-4C.2. Safe serialization for provider spend values.
 *
 * Money is integer micro-USD held as `bigint`. `JSON.stringify` throws on a bigint, and a silent `Number()` conversion
 * would lose precision above 2^53, so every value that leaves this module (results, anomaly records, stored snapshots)
 * is converted EXPLICITLY here: a bigint becomes its decimal string. Nothing in this module logs.
 */

/** Recursively converts bigint to a decimal string. Rejects values JSON cannot represent faithfully. */
export function toJsonSafe(value: unknown): unknown {
  if (typeof value === "bigint") return value.toString(10);
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new RangeError("a non-finite number cannot be serialized");
    return value;
  }
  if (Array.isArray(value)) return value.map(toJsonSafe);
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value as object)) {
      const v = (value as Record<string, unknown>)[k];
      if (v === undefined) continue;
      out[k] = toJsonSafe(v);
    }
    return out;
  }
  throw new TypeError(`a ${typeof value} cannot be serialized`);
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    const o = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(o).sort().map((k) => [k, canonical(o[k])]));
  }
  return value;
}

/** Deterministic JSON: sorted keys, bigint as strings. The basis of every fingerprint. */
export function canonicalStringify(value: unknown): string {
  return JSON.stringify(canonical(toJsonSafe(value)));
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** The ONE authorization fingerprint format: sha256 of the canonical string of the complete authorized bindings (R3-4C.2.2). */
export function authorizationFingerprintOf(authorizedBindings: unknown): string {
  return sha256Hex(canonicalStringify(authorizedBindings));
}

/** Safe non-negative integer bigint -> number for display fields only; throws instead of losing precision. */
export function bigintToSafeNumber(v: bigint): number {
  if (v < 0n || v > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError("value is outside the safe integer range");
  return Number(v);
}
