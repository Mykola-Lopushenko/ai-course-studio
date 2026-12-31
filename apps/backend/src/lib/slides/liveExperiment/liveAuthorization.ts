import {
  createExperimentalAuthorization,
  type ExperimentalAuthorization,
} from "../planner/realPlannerConfig";
import type { ExperimentPacket } from "./experimentPacket";

/**
 * Pre-15C Milestone P3B-2B.1 (READINESS ONLY). The live authorization ARTIFACT is a file the USER writes after
 * approving a specific packet. This module never creates one with consent filled in: the template leaves the
 * confirmation and the name EMPTY. It wraps (does not replace) the P3B-1 `ExperimentalAuthorization` and adds
 * bindings the runner also checks (experiment id, prompt version, output-token limit).
 */
export const LIVE_AUTHORIZATION_VERSION = "p3b2b2-live-authorization-2";

export interface LiveAuthorizationArtifact {
  artifactVersion: typeof LIVE_AUTHORIZATION_VERSION;
  experimentId: string;
  promptVersion: string;
  maxOutputTokens: number;
  confirmation: string;
  authorizedBy: string;
  repairAuthorized: boolean;
  scope: {
    modelId: string;
    promptFingerprint: string;
    scriptFingerprint: string;
    /** Authorization applies only to this exact output_config schema; any schema change invalidates it. */
    wireSchemaFingerprint: string;
    maxCalls: number;
    maxEstimatedCostMicroUsd: number;
  };
}

/** A template with the consent fields blank. It is NOT an authorization until the user fills them in. */
export function authorizationTemplate(packet: ExperimentPacket): LiveAuthorizationArtifact {
  return {
    artifactVersion: LIVE_AUTHORIZATION_VERSION,
    experimentId: packet.experimentId,
    promptVersion: packet.promptVersion,
    maxOutputTokens: packet.maxOutputTokens,
    confirmation: "",
    authorizedBy: "",
    repairAuthorized: false,
    scope: {
      modelId: packet.modelId,
      promptFingerprint: packet.promptFingerprint,
      scriptFingerprint: packet.scriptFingerprint,
      wireSchemaFingerprint: packet.wireSchemaFingerprint,
      maxCalls: packet.maxCalls,
      maxEstimatedCostMicroUsd: packet.authorizedSpendCeilingMicroUsd,
    },
  };
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

const TOP = [
  "artifactVersion",
  "experimentId",
  "promptVersion",
  "maxOutputTokens",
  "confirmation",
  "authorizedBy",
  "repairAuthorized",
  "scope",
];
const SCOPE = [
  "modelId",
  "promptFingerprint",
  "scriptFingerprint",
  "wireSchemaFingerprint",
  "maxCalls",
  "maxEstimatedCostMicroUsd",
];

/** Strict parse: exact key sets, exact types. Unknown keys are rejected, not ignored. */
export function parseLiveAuthorization(json: unknown): LiveAuthorizationArtifact {
  if (!isObj(json) || json.artifactVersion !== LIVE_AUTHORIZATION_VERSION)
    throw new Error("authorization: unsupported or missing artifactVersion");
  if (Object.keys(json).sort().join() !== [...TOP].sort().join())
    throw new Error("authorization: unexpected or missing fields");
  const s = json.scope;
  if (!isObj(s) || Object.keys(s).sort().join() !== [...SCOPE].sort().join())
    throw new Error("authorization: invalid scope");
  for (const k of ["experimentId", "promptVersion", "confirmation", "authorizedBy"])
    if (typeof json[k] !== "string") throw new Error(`authorization: ${k} must be a string`);
  if (typeof json.repairAuthorized !== "boolean")
    throw new Error("authorization: repairAuthorized must be boolean");
  for (const v of [json.maxOutputTokens, s.maxCalls, s.maxEstimatedCostMicroUsd])
    if (typeof v !== "number" || !Number.isSafeInteger(v))
      throw new Error("authorization: numbers must be integers");
  for (const k of ["modelId", "promptFingerprint", "scriptFingerprint", "wireSchemaFingerprint"])
    if (typeof s[k] !== "string") throw new Error(`authorization: scope.${k} must be a string`);
  return json as unknown as LiveAuthorizationArtifact;
}

/** Throws unless the user typed the exact phrase and a name. Delegates to the P3B-1 constructor (no second system). */
export function toExperimentalAuthorization(
  a: LiveAuthorizationArtifact,
): ExperimentalAuthorization {
  return createExperimentalAuthorization({
    confirmation: a.confirmation,
    authorizedBy: a.authorizedBy,
    scope: { ...a.scope },
    repairAuthorized: a.repairAuthorized,
  });
}
