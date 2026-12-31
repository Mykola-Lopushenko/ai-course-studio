import { projectLiveIntake } from "@ai-course-builder/shared";
import { db } from "./fake-prisma";

/** A structurally valid completed-intake snapshot payload (all four sections present, every field optional-null) - readable by projectSnapshotData. */
export const VALID_SNAPSHOT_DATA = { basics: {}, audienceAndGoals: {}, styleAndConstraints: {}, researchAndSources: {} };

/**
 * A snapshot payload IN SYNC with the course's current live intake (Fix2/F35: canonical mutations now require live intake to equal the latest snapshot). Falls back to the structurally
 * valid empty payload when the course row does not exist (a foreign / unknown course).
 */
export function syncedSnapshotData(courseId: string): unknown {
  const row = db.courses.find((c) => c.id === courseId);
  if (!row) return VALID_SNAPSHOT_DATA;
  const live = projectLiveIntake(row as never);
  return live.ok ? live.value : VALID_SNAPSHOT_DATA;
}

/**
 * UX-3C.5A.4A.2b-Fix1 (F30). Canonical mutations (confirm, adoption, recommendation/clarification) now fail closed without a verified intake basis, so fixtures that seed canonical
 * versions directly must record a LEGITIMATE basis: the id of a real, readable CourseBriefVersion of the same course. Returns the course's latest snapshot id, creating version 1 when
 * the course has none (so every canonical seeded for one course in a test shares the one current snapshot).
 */
export function ensureIntakeSnapshot(courseId: string): string {
  const existing = db.courseBriefVersions.filter((v) => v.courseId === courseId).sort((a, b) => b.version - a.version)[0];
  if (existing) return existing.id;
  const id = `cbrv-${courseId}-v1`;
  db.courseBriefVersions.push({ id, courseId, version: 1, dataJson: syncedSnapshotData(courseId), submittedAt: new Date() } as never);
  return id;
}
