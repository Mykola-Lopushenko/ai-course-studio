import { canonicalJson, sha256Hex } from "../reviewItems";
import { draftWireJsonSchema } from "./slidePlanDraftSchema";

/**
 * Pre-15C Milestone P3B-2B.2B (OFFLINE). The fingerprint of the EXACT JSON Schema object sent as
 * `output_config.format.schema`. It is computed from the schema value itself (key-sorted canonical JSON, array order
 * preserved), never from a stored copy, so any change to any field, type, enum value or required entry changes it.
 *
 * There is deliberately no second schema definition here: `draftWireSchemaFingerprint()` hashes the one object
 * `draftWireJsonSchema()` returns, and the transport re-hashes the schema it is about to send and compares.
 * This is NOT the schema text embedded in the prompt (`draftPromptJsonSchema`), which the prompt fingerprint covers.
 */
export const WIRE_SCHEMA_FINGERPRINT_VERSION = "p3b2b2-wire-schema-fingerprint-1";

export function wireSchemaFingerprint(schema: unknown): string {
  return sha256Hex(`${WIRE_SCHEMA_FINGERPRINT_VERSION}\n${canonicalJson(schema)}`);
}

export function draftWireSchemaFingerprint(): string {
  return wireSchemaFingerprint(draftWireJsonSchema());
}
