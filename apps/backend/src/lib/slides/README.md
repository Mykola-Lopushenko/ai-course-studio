# Slide Plan v2: contract, span resolution, pre-render validation (Pre-15C, Milestone P1)

Status legend: **IMPLEMENTED** = real, tested code. **MOCK-ONLY** = fixture/test support, not product behaviour.
**FUTURE** = not built in P1.

Nothing here is called by a live flow. No Gamma, Claude, OpenAI or ElevenLabs integration exists in this code, and the
existing slide provider, renderer, routes, Prisma schema and audio/video pipeline are unchanged.

## What exists

| Piece                                                                                                                                                                                                                                    | File                                                   | Status                                     |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ | ------------------------------------------ |
| Slide Plan v2 Zod schema (optional `plan` on a slide)                                                                                                                                                                                    | `packages/shared/src/schemas/slidePlan.ts`, `slide.ts` | IMPLEMENTED                                |
| Quote-to-span resolver                                                                                                                                                                                                                   | `sourceSpanResolver.ts`                                | IMPLEMENTED                                |
| Pre-render validator (`validateSlidePlans`)                                                                                                                                                                                              | `slidePlanValidator.ts`                                | IMPLEMENTED                                |
| Review items, fingerprints, low-risk grouping, pure `evaluatePlanApproval` (blocks FAIL, INCONCLUSIVE and internally inconsistent results; it cannot detect a forged but self-consistent result, so P2 must pass a freshly computed one) | `reviewItems.ts`                                       | IMPLEMENTED (not wired to any route or UI) |
| Deterministic mock planner + invalid cases                                                                                                                                                                                               | `mockSlidePlanner.ts`                                  | MOCK-ONLY                                  |
| Review UI, approval endpoint/persistence, renderer, Gamma/Claude planning, notes in PPTX, per-slide audio                                                                                                                                |                                                        | FUTURE (P2+)                               |

## Schema

`slideCoreSchema` is the original v1 slide and is what every LIVE path uses (Claude/mock generation output,
manual edit input, wire deck shape): an unexpected `plan` there is stripped, never validated or persisted, so it can't
fail a generation. `slideSchema = slideCoreSchema + optional plan` is used only by the P1 validator and future (P2+) work.

`plan` is stored inside the existing `slideJson` (a `Json` column): no new model, migration or column. Slides without
`plan` (every legacy deck) parse exactly as before. Every object inside `plan` is `.strict()`, so a planner cannot supply
offsets, validation results, approvals or any other extra key; they are rejected, not ignored.

Provenance of each visible string: `exact-quote`, `faithful-summary`, `user-approved-addition`, `decorative-non-text`,
`provider-generated-addition`. Relationships (`sequence`, `cause`, `contrast`, `juxtaposition`, `grouping`, `none`) are
content: they must be declared in `relations` and are validated and reviewed, never implied by layout.

## Trust boundary

- Planner output is untrusted. The planner supplies `sectionId` + `quote` only.
- The application computes offsets, resolved spans, validation states, review items and fingerprints.
- The approved script (version id + sections) is an application input and is never read from the plan.
- User-addition approvals are a separate trusted validator input (`trustedUserAdditionApprovals`), matched on slide id,
  element id and the SHA-256 of the exact text. A plan cannot approve itself.

## Offset convention

Offsets are UTF-16 code units (JavaScript string indices), relative to the section text `heading + "\n" + content`.
`endOffset` is exclusive. Matching is exact: case-, punctuation- and whitespace-sensitive, within the declared section
only. Overlapping matches are counted; more than one match is reported as `ambiguous` and no match is chosen. No LLM or
fuzzy matching is involved.

## Validation states

`FAIL > INCONCLUSIVE > NEEDS_HUMAN_REVIEW > PASS`.

- **FAIL**: deterministic defect (bad structure, missing/ambiguous/misquoted source, provider text, unapproved user
  addition, decorative text, unsupported number or unrelated summary, cause/contrast without support, sequence against
  script order, duplicate/contradictory/cyclic relations, repeated source, narration gap or duplicate, wrong script
  version). Never overridable.
- **INCONCLUSIVE**: the validator cannot judge (unusable approved script, no plan, plan slides mixed with legacy slides so
  narration coverage is unknown, internal error). Not approval.
- **NEEDS_HUMAN_REVIEW**: no defect, but a person must decide (every faithful summary, every relation, order differences,
  declared repeats/reuse). One review item per decision; grouping of low-risk items is presentation only.
- **PASS**: nothing to review.

Density limits (words, elements, relations) are warnings by default and become FAIL only with `densityBlocking`.

## Limits (read before relying on it)

- Exact quotes are proven. Summary fidelity and relation meaning are **not**: the summary heuristics (new numbers,
  strengthening words, negation, new capitalised words, lexical overlap) only catch obvious defects and raise risk
  levels. A cited quote that mentions both ends of a causal arrow does not prove the cause.
- Heuristics are English-oriented.
- `evaluatePlanApproval` is a pure function. P1 has no approval persistence, no endpoint and no change to the existing
  deck approval flow. Approvals must be invalidated by content/source change; the fingerprint (content, quotes, source
  text hashes, relation endpoints, script version, no timestamps) is what makes that possible later.

## Mock planner

`mockPlanCaseA()` (exact quotes), `mockPlanCaseB()` (faithful summaries) and `mockPlanCaseC()` (19 invalid/risky cases)
over a 4-card fixture script. Fixture data only; it does not model a real planner.

## Tests

`packages/shared/tests/slidePlan.test.ts`, `apps/backend/tests/slidePlan{Resolver,Validator,ReviewItems,MockPlanner}.test.ts`.
