import { readFileSync } from "node:fs";
import { planReviewDecisionSchema, type PlanReviewDecision } from "@ai-course-builder/shared";
import { blocking, warning, type PlannerDiagnostic } from "../planner/plannerDiagnostics";

/**
 * Pre-15C Milestone P3A (OFFLINE). Loads reviewer decisions from a LOCAL JSON FILE, only when a path is supplied.
 * This is a SIMULATION. A reviewerId in a local file is not an authenticated identity, and an offline approval is
 * not production authorization. The loader only filters and reports; the real gate is `evaluatePlanApproval`, which
 * is always run on a validation result recomputed from the assembled plan and the canonical script.
 */
export const DECISIONS_FORMAT = "p3a-offline-review-decisions-1";
const GROUP_KEYS = ["groupid", "itemids", "groupdecision", "group", "slidedecision"];

export interface LoadedDecisions {
  /** Schema-valid, non-conflicting decisions for known items. Stale ones are kept so P1 can count them as stale. */
  decisions: PlanReviewDecision[];
  diagnostics: PlannerDiagnostic[];
  stats: {
    received: number;
    accepted: number;
    invalid: number;
    conflicting: number;
    unknown: number;
  };
}

export function readDecisionsFile(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}

export function loadOfflineDecisions(
  raw: unknown,
  ctx: { knownItems: ReadonlyMap<string, string>; scriptVersionId: string },
): LoadedDecisions {
  const diagnostics: PlannerDiagnostic[] = [];
  const stats = { received: 0, accepted: 0, invalid: 0, conflicting: 0, unknown: 0 };
  const none = (): LoadedDecisions => ({ decisions: [], diagnostics, stats });
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    diagnostics.push(blocking("decisions-format", "$", "the decision file must be a JSON object"));
    return none();
  }
  const file = raw as Record<string, unknown>;
  if (file.format !== DECISIONS_FORMAT) {
    diagnostics.push(
      blocking("decisions-format", "format", `format must be "${DECISIONS_FORMAT}"`),
    );
    return none();
  }
  if (file.offlineSimulationOnly !== true) {
    diagnostics.push(
      blocking(
        "decisions-not-offline-marked",
        "offlineSimulationOnly",
        "the decision file must declare offlineSimulationOnly: true",
      ),
    );
    return none();
  }
  if (!Array.isArray(file.decisions)) {
    diagnostics.push(blocking("decisions-format", "decisions", "decisions must be an array"));
    return none();
  }
  const byItem = new Map<string, PlanReviewDecision[]>();
  file.decisions.forEach((d, i) => {
    stats.received++;
    const path = `decisions[${i}]`;
    if (d && typeof d === "object" && !Array.isArray(d)) {
      const groupKey = Object.keys(d).find((k) => GROUP_KEYS.includes(k.toLowerCase()));
      if (groupKey) {
        stats.invalid++;
        diagnostics.push(
          blocking(
            "decision-group-level-rejected",
            `${path}.${groupKey}`,
            "decisions are per review item; a group-level decision is not accepted",
          ),
        );
        return;
      }
    }
    const parsed = planReviewDecisionSchema.safeParse(d);
    if (!parsed.success) {
      stats.invalid++;
      diagnostics.push(
        blocking(
          "decision-invalid",
          path,
          parsed.error.issues
            .slice(0, 3)
            .map((x) => `${x.path.join(".") || "$"}: ${x.message}`)
            .join("; "),
        ),
      );
      return;
    }
    const dec = parsed.data;
    const fp = ctx.knownItems.get(dec.reviewItemId);
    if (fp === undefined) {
      stats.unknown++;
      diagnostics.push(
        blocking(
          "decision-unknown-item",
          path,
          `no review item "${dec.reviewItemId}" in this plan`,
        ),
      );
      return;
    }
    if (dec.fingerprint !== fp || dec.scriptVersionId !== ctx.scriptVersionId)
      diagnostics.push(
        warning(
          "decision-invalid",
          path,
          `decision for "${dec.reviewItemId}" is stale (fingerprint or script version differs) and will not count`,
        ),
      );
    const list = byItem.get(dec.reviewItemId) ?? [];
    list.push(dec);
    byItem.set(dec.reviewItemId, list);
  });
  const decisions: PlanReviewDecision[] = [];
  for (const [itemId, list] of byItem) {
    const distinct = new Set(
      list.map((d) => `${d.decision}|${d.fingerprint}|${d.scriptVersionId}|${d.reviewerId}`),
    );
    if (distinct.size > 1) {
      stats.conflicting++;
      diagnostics.push(
        blocking(
          "decision-conflict",
          itemId,
          `item "${itemId}" has inconsistent duplicate decisions; all of them are dropped`,
        ),
      );
      continue;
    }
    decisions.push(list[0]!);
    stats.accepted++;
  }
  return { decisions, diagnostics, stats };
}
