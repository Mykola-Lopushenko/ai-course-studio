import type { Prisma } from "@prisma/client";

type Tx = Prisma.TransactionClient;

/**
 * UX-3C.5A.4B.5.4-Fix2B / D39. VERIFICATION OF THE ORIGINAL ACCEPTANCE EVIDENCE of a dependent-stage job (script, slides, voice, video).
 *
 * WHY. A structurally valid snapshot is not trustworthy by itself, and neither is a copy that merely equals another copy. This function reads the independent persisted records that were
 * written when the job was ACCEPTED and requires them to agree. It is read-only, takes no lock of its own (it runs under the caller's Course lock) and never catches database errors: a
 * transient failure propagates, so it can never be mistaken for "evidence unconfirmed".
 *
 * WHAT IS CHECKED (every check is a fixed reason code; nothing from the database is echoed):
 *   QUOTE_MISSING                  the accepted quote row the job points at is absent
 *   QUOTE_COURSE_MISMATCH          the quote belongs to another course than the job
 *   QUOTE_STAGE_MISMATCH           the quote was issued for another stage
 *   QUOTE_WORKSPACE_MISMATCH       the quote's workspace is not the course's workspace
 *   SNAPSHOT_QUOTE_MISMATCH        the job's inputSnapshot is not identical to the quote's frozen costDriversJson (job creation copies it verbatim)
 *   ACCEPTED_AFTER_EXPIRY          the job row was created after the quote expired (a quote can only be accepted while valid)
 *   LEDGER_RESERVE_MISSING         no RESERVE ledger entry exists for the job
 *   LEDGER_NOT_EXACT               anything other than exactly one entry, or an entry that is not a RESERVE (a prior settlement, a duplicate reservation)
 *   LEDGER_RESERVE_MISMATCH        the RESERVE's workspace, quote or amount differs from the accepted quote (amount must equal the quote's estimatedCredits exactly)
 * Snapshot equality alone proves nothing (the two copies could have been damaged together), which is why the reservation - written by a different code path in the same acceptance
 * transaction - must agree with the quote as well. The immutable DEPENDENCY relationships (lesson / outline / script / deck / audio / canonical / strategy) are checked by the classifier.
 *
 * `confirmed: false` means the original evidence integrity is NOT established. The caller must then protect the job (OPERATOR_HOLD); it must never publish, charge or release on this basis.
 */
export type EvidenceVerdict = { confirmed: true } | { confirmed: false; reason: string };

const OK: EvidenceVerdict = { confirmed: true };
const no = (reason: string): EvidenceVerdict => ({ confirmed: false, reason });

/** Deterministic JSON text with sorted object keys (so key order never decides equality). Only plain JSON values are expected. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const o = value as Record<string, unknown>;
  return `{${Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
    .join(",")}}`;
}

export interface EvidenceJob {
  id: string;
  courseId: string;
  stage: string;
  quoteId: string;
  inputSnapshot: Prisma.JsonValue | null;
  createdAt: Date;
}

export async function verifyOriginalAcceptanceEvidence(tx: Tx, job: EvidenceJob, course: { workspaceId: string }): Promise<EvidenceVerdict> {
  const quote = await tx.generationQuote.findUnique({ where: { id: job.quoteId } });
  if (!quote) return no("QUOTE_MISSING");
  if (quote.courseId !== job.courseId) return no("QUOTE_COURSE_MISMATCH");
  if (quote.stage !== job.stage) return no("QUOTE_STAGE_MISMATCH");
  if (quote.workspaceId !== course.workspaceId) return no("QUOTE_WORKSPACE_MISMATCH");
  if (job.inputSnapshot === null || quote.costDriversJson === null || canonicalJson(job.inputSnapshot) !== canonicalJson(quote.costDriversJson)) return no("SNAPSHOT_QUOTE_MISMATCH");
  if (job.createdAt.getTime() > quote.expiresAt.getTime()) return no("ACCEPTED_AFTER_EXPIRY");

  const entries = await tx.creditLedgerEntry.findMany({ where: { jobId: job.id } });
  if (entries.length === 0) return no("LEDGER_RESERVE_MISSING");
  const only = entries[0]!;
  if (entries.length !== 1 || only.type !== "RESERVE") return no("LEDGER_NOT_EXACT");
  if (only.workspaceId !== quote.workspaceId || (only.quoteId ?? null) !== quote.id || only.amount !== quote.estimatedCredits || !Number.isSafeInteger(only.amount) || only.amount <= 0) {
    return no("LEDGER_RESERVE_MISMATCH");
  }
  return OK;
}
