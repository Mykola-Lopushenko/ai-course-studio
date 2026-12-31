/**
 * UX-3C.5A.4A.P2.2 - independent activation gate for CHECKPOINT-MANAGED brief_analysis execution.
 *
 * BRIEF_ANALYSIS_CHECKPOINT_EXECUTION_READY is a compile-time default of `false`. It decides ONLY whether a NEVER-STARTED brief_analysis job may begin a
 * new checkpoint-managed first claim (provider call -> durable checkpoint -> publication). It deliberately does NOT affect:
 *   - jobs that are ALREADY checkpoint-managed (an episode-owned claim or an existing checkpoint): they are always handled by the checkpoint-aware paths
 *     (publication-only execution, stale recovery, cancellation protection) and NEVER fall back to the legacy provider path, whatever this gate says;
 *   - stale recovery, which stays checkpoint-aware even while the gate is false;
 *   - the Slides V2 / PRODUCTION_EXECUTION_READY gate, which is a separate, untouched switch;
 *   - any other stage.
 *
 * There is NO environment variable, configuration file, request header or database flag that can turn this on. The only mutator is
 * setBriefAnalysisCheckpointExecutionReadyForTests below, which refuses to run outside NODE_ENV === "test" (the check can only RESTRICT; it never enables
 * anything). Production code never imports the setter.
 */
export const BRIEF_ANALYSIS_CHECKPOINT_EXECUTION_READY = false;

let ready: boolean = BRIEF_ANALYSIS_CHECKPOINT_EXECUTION_READY;

export function isBriefAnalysisCheckpointExecutionReady(): boolean {
  return ready;
}

/** Test-only activation. Throws outside the test environment so it can never be used to activate production execution. */
export function setBriefAnalysisCheckpointExecutionReadyForTests(value: boolean): void {
  if (process.env.NODE_ENV !== "test") {
    throw new Error("The brief-analysis checkpoint execution gate can only be changed by tests.");
  }
  ready = value;
}

/** Test-only reset to the compile-time default. */
export function resetBriefAnalysisCheckpointExecutionGateForTests(): void {
  if (process.env.NODE_ENV !== "test") {
    throw new Error("The brief-analysis checkpoint execution gate can only be changed by tests.");
  }
  ready = BRIEF_ANALYSIS_CHECKPOINT_EXECUTION_READY;
}
