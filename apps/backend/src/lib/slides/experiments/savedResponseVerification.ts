import { sha256Hex } from "../reviewItems";
import { buildSentenceIndex, scriptFingerprint } from "../planner/sentenceIndexer";
import { buildSlidePlanPrompt } from "../planner/slidePlanPrompt";
import { draftWireSchemaFingerprint } from "../planner/wireSchemaFingerprint";
import { EXPERIMENT_PACKET_VERSION, expectedExperimentId } from "../planner/experimentIdentity";
import { PACKET_VERSION } from "./reviewPacket";
import { PROPOSED_FIRST_RUN_CONFIG } from "./realPlanningDryRun";
import { getFixture } from "./syntheticLesson";

/**
 * Pre-15C Milestone P3B-2B.6 (OFFLINE, PURE). Verifies the artifacts of a finished live planning experiment BEFORE the
 * saved model response is replayed. No file, network, SDK, environment or ledger access: the caller passes parsed JSON
 * and the response text.
 *
 * Every bound value is RECOMPUTED from the real fixture and code; the packet and the summary are only compared, never
 * trusted. What this can NOT prove: the saved summary records no hash of the response, so the response cannot be
 * cryptographically bound to the experiment. The replay therefore needs an explicit local trust decision
 * (`trustLocalResponse`), and the available consistency evidence is reported as exactly that, not as provenance.
 */
export const REPLAY_VERIFICATION_VERSION = "p3b2b6-replay-verification-1";
export const MAX_SAVED_RESPONSE_CHARS = 200_000;

export interface VerificationCheck {
  id: string;
  ok: boolean;
  detail: string;
}

export interface VerifiedReplayInputs {
  ok: boolean;
  checks: VerificationCheck[];
  failures: string[];
  experimentId: string | null;
  fixtureName: string | null;
  responseSha256: string | null;
  responseChars: number;
  /** What the response is bound to, stated honestly. */
  provenance: {
    status: "UNVERIFIED_LOCAL_FILE";
    explicitLocalTrustGiven: boolean;
    cryptographicBinding: false;
    note: string;
  };
  limitations: string[];
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown): v is string => typeof v === "string" && v !== "";

export function verifySavedExperimentArtifacts(input: {
  packet: unknown;
  summary: unknown;
  reviewPacket: unknown;
  responseText: unknown;
  trustLocalResponse: boolean;
}): VerifiedReplayInputs {
  const checks: VerificationCheck[] = [];
  const add = (id: string, ok: boolean, detail: string) => checks.push({ id, ok, detail });
  const result = (extra: Partial<VerifiedReplayInputs> = {}): VerifiedReplayInputs => ({
    ok: checks.every((c) => c.ok),
    checks,
    failures: checks.filter((c) => !c.ok).map((c) => `${c.id}: ${c.detail}`),
    experimentId: null,
    fixtureName: null,
    responseSha256: null,
    responseChars: 0,
    provenance: {
      status: "UNVERIFIED_LOCAL_FILE",
      explicitLocalTrustGiven: input.trustLocalResponse === true,
      cryptographicBinding: false,
      note:
        "The saved summary records no hash of the response and the response carries no signature, so it cannot be " +
        "cryptographically bound to this experiment. It is replayed only because the operator explicitly trusted this " +
        "local file. Consistency evidence (rebuilt review packet equals the saved one, fingerprints match) shows the " +
        "files agree with each other; it is not proof of origin.",
    },
    limitations: [
      "No response hash was recorded by the live run; the hash computed here is observed now, not verified against a record.",
      "A reviewerId or any local file is not an authenticated identity.",
    ],
    ...extra,
  });

  // 1. packet structure
  const p = input.packet;
  const requiredStrings = [
    "experimentId",
    "fixtureName",
    "scriptVersionId",
    "scriptFingerprint",
    "promptVersion",
    "promptFingerprint",
    "wireSchemaFingerprint",
    "modelId",
  ];
  const packetOk =
    isObj(p) &&
    p.packetVersion === EXPERIMENT_PACKET_VERSION &&
    requiredStrings.every((k) => str(p[k])) &&
    Number.isSafeInteger(p.maxOutputTokens) &&
    Number.isSafeInteger(p.maxCalls) &&
    Number.isSafeInteger(p.authorizedSpendCeilingMicroUsd) &&
    p.repairAllowed === false &&
    p.executionStatus === "NOT_EXECUTED";
  add(
    "packet-structure",
    packetOk,
    packetOk
      ? `packet ${EXPERIMENT_PACKET_VERSION}`
      : `packet is malformed or not version ${EXPERIMENT_PACKET_VERSION}`,
  );
  if (!packetOk || !isObj(p)) return result();
  const packet = p as Record<string, string | number>;
  const experimentId = String(packet.experimentId);

  // 2. fixture, script fingerprint (recomputed from the real fixture)
  let fixture: ReturnType<typeof getFixture> | null = null;
  try {
    fixture = getFixture(String(packet.fixtureName));
  } catch {
    fixture = null;
  }
  add("fixture-known", fixture !== null, fixture ? String(packet.fixtureName) : "unknown fixture");
  if (!fixture) return result({ experimentId });
  const script = fixture.script;
  const fp = scriptFingerprint(script);
  add(
    "script-fingerprint",
    fp === packet.scriptFingerprint && script.scriptVersionId === packet.scriptVersionId,
    "recomputed from the fixture",
  );

  // 3. prompt fingerprint (recomputed)
  let prompt: ReturnType<typeof buildSlidePlanPrompt> | null = null;
  try {
    prompt = buildSlidePlanPrompt({ index: buildSentenceIndex(script), script });
  } catch {
    prompt = null;
  }
  add(
    "prompt-fingerprint",
    prompt !== null &&
      prompt.fingerprint === packet.promptFingerprint &&
      prompt.promptVersion === packet.promptVersion,
    "recomputed from the fixture and prompt builder",
  );

  // 4. wire schema fingerprint (recomputed from the real schema object)
  const wireFp = draftWireSchemaFingerprint();
  add("wire-schema-fingerprint", wireFp === packet.wireSchemaFingerprint, "recomputed");

  // 5. identity recomputation and approved model / limits
  const cfg = PROPOSED_FIRST_RUN_CONFIG;
  const idNow = expectedExperimentId({
    scriptFingerprint: fp,
    promptFingerprint: prompt?.fingerprint ?? "",
    wireSchemaFingerprint: wireFp,
    promptVersion: prompt?.promptVersion ?? "",
    modelId: String(packet.modelId),
    maxOutputTokens: Number(packet.maxOutputTokens),
    maxCalls: Number(packet.maxCalls),
    maxEstimatedCostMicroUsd: Number(packet.authorizedSpendCeilingMicroUsd),
  });
  add("experiment-id", idNow === experimentId, "recomputed from the bound values");
  add(
    "approved-configuration",
    packet.modelId === cfg.modelId &&
      packet.maxOutputTokens === cfg.maxOutputTokens &&
      packet.maxCalls === 1,
    `${String(packet.modelId)}, max_tokens ${String(packet.maxOutputTokens)}, one call`,
  );

  // 6. saved summary
  const s = input.summary;
  const sOk =
    isObj(s) &&
    s.experimentId === experimentId &&
    s.model === packet.modelId &&
    s.scriptFingerprint === fp &&
    s.promptFingerprint === prompt?.fingerprint &&
    s.wireSchemaFingerprint === wireFp &&
    s.promptVersion === packet.promptVersion &&
    s.pipelineStatus === "PLAN_READY" &&
    s.sdkRequestCount === 1 &&
    Array.isArray(s.diagnostics) &&
    s.diagnostics.length === 0 &&
    (s.providerError === null || s.providerError === undefined) &&
    s.strictRenderAllowed === false &&
    s.humanApprovalEstablished === false;
  add(
    "saved-summary",
    sOk,
    sOk
      ? "ids and fingerprints match; PLAN_READY; one request; no approval established"
      : "summary is missing, inconsistent with the packet, not PLAN_READY, or claims approval",
  );

  // 7. saved review packet (structure only here; the rebuilt packet is compared during the replay)
  const rp = input.reviewPacket;
  const decisions =
    isObj(rp) && isObj(rp.decisionTemplate) && Array.isArray(rp.decisionTemplate.decisions)
      ? rp.decisionTemplate.decisions
      : null;
  const rpOk =
    isObj(rp) &&
    rp.packetVersion === PACKET_VERSION &&
    rp.experimentId === experimentId &&
    rp.scriptFingerprint === fp &&
    rp.scriptVersionId === script.scriptVersionId &&
    rp.notEvidenceOfReview === true &&
    rp.offlineSimulationOnly === true &&
    Array.isArray(rp.slides) &&
    Array.isArray(rp.reviewItems) &&
    decisions !== null &&
    decisions.every(
      (d) => isObj(d) && typeof d.decision === "string" && d.decision.startsWith("PLACEHOLDER"),
    );
  add(
    "saved-review-packet",
    rpOk,
    rpOk
      ? "ids match; contains only placeholder decisions"
      : "review packet is missing, malformed, for another experiment, or contains a filled-in decision",
  );

  // 8. response text: type, size cap before any parse, hash
  const t = input.responseText;
  const tOk = typeof t === "string" && t.trim() !== "" && t.length <= MAX_SAVED_RESPONSE_CHARS;
  add(
    "response-text",
    tOk,
    tOk
      ? `${(t as string).length} characters`
      : `empty, not text, or over ${MAX_SAVED_RESPONSE_CHARS} characters`,
  );
  add(
    "response-provenance-trust",
    input.trustLocalResponse === true,
    input.trustLocalResponse === true
      ? "operator explicitly trusted the local response file (no cryptographic binding exists)"
      : "the response cannot be cryptographically bound to the experiment; pass the explicit local-trust option",
  );

  return result({
    experimentId,
    fixtureName: String(packet.fixtureName),
    responseSha256: tOk ? sha256Hex(t as string) : null,
    responseChars: tOk ? (t as string).length : 0,
  });
}
