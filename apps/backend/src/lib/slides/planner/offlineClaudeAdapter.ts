/**
 * Pre-15C Milestone P3A (OFFLINE). A MOCK-ONLY stand-in for a Claude planning call. It replays scripted raw
 * responses. It does not import an SDK, read a key, or open a connection, and it enforces the one-plan-plus-one-repair
 * call budget so a loop can never become a third call.
 */
export const MAX_PLANNER_CALLS = 2;

export type PlannerRequestKind = "plan" | "repair";

export interface PlannerRequest {
  kind: PlannerRequestKind;
  system: string;
  user: string;
}

export interface PlannerResponse {
  rawText: string;
  source: "offline-mock";
}

export class PlannerCallLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PlannerCallLimitError";
  }
}

export interface ScriptedResponses {
  /** Raw text the mock "model" returns for the initial planning request. */
  plan: string;
  /** Raw text for the single repair request, or null/undefined when no repair is scripted. */
  repair?: string | null;
}

export interface OfflineClaudeAdapter {
  readonly mode: "offline-mock";
  readonly paidCalls: 0;
  readonly networkCalls: 0;
  call(request: PlannerRequest): Promise<PlannerResponse | null>;
  callCount(): number;
}

export function createOfflineClaudeAdapter(scripted: ScriptedResponses): OfflineClaudeAdapter {
  let planCalls = 0;
  let repairCalls = 0;
  return {
    mode: "offline-mock",
    paidCalls: 0,
    networkCalls: 0,
    callCount: () => planCalls + repairCalls,
    async call(request) {
      if (planCalls + repairCalls >= MAX_PLANNER_CALLS)
        throw new PlannerCallLimitError(
          `at most ${MAX_PLANNER_CALLS} planner calls (one plan, one repair) are allowed`,
        );
      if (request.kind === "plan") {
        if (planCalls >= 1) throw new PlannerCallLimitError("only one planning request is allowed");
        planCalls++;
        return { rawText: scripted.plan, source: "offline-mock" };
      }
      if (planCalls === 0) throw new PlannerCallLimitError("a repair needs a prior plan request");
      if (repairCalls >= 1) throw new PlannerCallLimitError("only one repair request is allowed");
      repairCalls++;
      return scripted.repair == null ? null : { rawText: scripted.repair, source: "offline-mock" };
    },
  };
}
