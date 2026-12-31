import type { Prisma } from "@prisma/client";
import type { SeedPredecessorRow } from "./canonicalBrief.seed";

type Tx = Prisma.TransactionClient;

interface PredecessorSourceRow {
  id: string;
  courseId: string;
  version: number;
  status: string;
  contentJson: Prisma.JsonValue;
  basisBriefVersionId: string;
  revision?: number | null;
}

/**
 * UX-3C.5C/5D (D5 / D-N3). Reads the seed predecessor of a course INSIDE a Course-locked transaction: the latest canonical version that is still a live working
 * source (IN_REVIEW, APPROVED or WAIVED). A STALE row - superseded, born stale or explicitly discarded - is history and is never a predecessor, so a discarded draft is
 * never silently resurrected and an obsolete draft never feeds a new one.
 */
export async function selectSeedPredecessor(tx: Tx, courseId: string): Promise<SeedPredecessorRow | null> {
  const row = await tx.canonicalBriefVersion.findFirst({
    where: { courseId, status: { in: ["IN_REVIEW", "APPROVED", "WAIVED"] } },
    orderBy: { version: "desc" },
  });
  return row ? readSeedPredecessorRow(tx, row) : null;
}

/** Adds the immutable Intake snapshot the predecessor was analysed from (null when that row is missing or belongs to another course: never guessed). */
export async function readSeedPredecessorRow(tx: Tx, row: PredecessorSourceRow): Promise<SeedPredecessorRow> {
  const basis = await tx.courseBriefVersion.findUnique({ where: { id: row.basisBriefVersionId } });
  return {
    id: row.id,
    version: row.version,
    status: row.status as SeedPredecessorRow["status"],
    revision: row.revision ?? 1,
    contentJson: row.contentJson,
    basisBriefVersionId: row.basisBriefVersionId,
    basisDataJson: basis && basis.courseId === row.courseId ? basis.dataJson : null,
  };
}
