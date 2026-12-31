/**
 * A4-R3-1 (D4): the ONE authoritative ceiling on slides in a single Slide Plan v2 deck. It is a technical ceiling, not a
 * target: a short lesson needs only a few slides. A draft with more slides is REJECTED whole (never truncated to fit).
 * This neutral module exists so the planner's draft schema (which enforces it for model output) and the persistence
 * boundary (which enforces it again for anything about to be stored, through the facade) read the same number.
 * Raising or lowering it changes the planner wire schema, so `DRAFT_SCHEMA_VERSION` must be bumped with it.
 */
export const MAX_SLIDE_PLAN_SLIDES = 20;
