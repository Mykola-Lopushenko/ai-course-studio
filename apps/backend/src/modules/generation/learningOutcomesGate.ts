import { CodedHttpError } from "../../middleware/errorHandler";
import { env } from "../../config/env";

/**
 * UX-3C.5C/5D (H21 / H28). The explicit FAIL-CLOSED execution gate of the AI Learning Outcomes stage (`learning_outcomes_edit`).
 *
 * WHY IT EXISTS. The newest provider-spend infrastructure (durable attempt ledger, authorized transport, evidence-aware send) is wired only to the slide-plan stage; the generic
 * stage pipeline calls the provider through the plain legacy provider with SDK-level retries and no durable pre-send intent. The approved contract forbids inheriting that
 * limitation for this stage, and the missing contract (a stage binding, a send coordinator and an execution path for this stage on the provider-spend service) is a separate
 * architectural decision. Until it is made and validated, REAL provider execution for this stage must be impossible.
 *
 * WHAT IT DECIDES. Only the provider the stage would run on:
 *   - `mock` (the offline, deterministic provider) is always available;
 *   - any real provider is available only while LEARNING_OUTCOMES_REAL_EXECUTION_READY is true.
 * It is enforced at QUOTE creation and at JOB acceptance - before any credit is reserved - so a disabled gate can never strand a paid job. There is no environment variable,
 * configuration file, request field or database flag that can turn it on; the only mutator is the NODE_ENV=test setter below, which can only be used by tests.
 *
 * It is independent of, and does not touch, BRIEF_ANALYSIS_CHECKPOINT_EXECUTION_READY and PRODUCTION_EXECUTION_READY.
 */
export const LEARNING_OUTCOMES_REAL_EXECUTION_READY = false;

let ready: boolean = LEARNING_OUTCOMES_REAL_EXECUTION_READY;

export function isLearningOutcomesRealExecutionReady(): boolean {
  return ready;
}

/** Whether a NEW AI Learning Outcomes quote / job may be accepted for the configured provider. */
export function isLearningOutcomesExecutionAvailable(provider: string = env.AI_PROVIDER): boolean {
  return provider === "mock" || ready;
}

export const LEARNING_OUTCOMES_EXECUTION_UNAVAILABLE_CODE = "LEARNING_OUTCOMES_EXECUTION_UNAVAILABLE";

export function learningOutcomesExecutionUnavailableError(): CodedHttpError {
  return new CodedHttpError(
    409,
    LEARNING_OUTCOMES_EXECUTION_UNAVAILABLE_CODE,
    "AI learning outcome suggestions are not available yet. You can still write and edit your outcomes yourself.",
  );
}

/** Throws unless a new quote / job for this stage may be accepted. Called before any reservation. */
export function assertLearningOutcomesExecutionAvailable(provider: string = env.AI_PROVIDER): void {
  if (!isLearningOutcomesExecutionAvailable(provider)) throw learningOutcomesExecutionUnavailableError();
}

/** Test-only activation. Throws outside the test environment so it can never be used to open the gate in production. */
export function setLearningOutcomesRealExecutionReadyForTests(value: boolean): void {
  if (process.env.NODE_ENV !== "test") throw new Error("The learning outcomes execution gate can only be changed by tests.");
  ready = value;
}

export function resetLearningOutcomesExecutionGateForTests(): void {
  if (process.env.NODE_ENV !== "test") throw new Error("The learning outcomes execution gate can only be changed by tests.");
  ready = LEARNING_OUTCOMES_REAL_EXECUTION_READY;
}
