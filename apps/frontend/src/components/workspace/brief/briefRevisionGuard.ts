/**
 * UX-3C.5CD.FIX2 (item 1). The revision a review action is based on.
 *
 * A mutation must carry the revision of the state the user ACTUALLY SAW and acted on - never "whatever the cache holds when the request is sent" (a background refetch could have
 * delivered another tab's change in between, and the old local action would then be applied on top of it with a fresh-looking revision). The panel therefore keeps an ACKNOWLEDGED
 * revision per version: it moves only (a) when a version is first shown, (b) after this tab's OWN awaited write advanced the revision by exactly one, or (c) when the user explicitly
 * chooses to review the latest changes. While the displayed revision differs from the acknowledged one, review actions (decide, answer, confirm, edit) are unavailable.
 */
export interface RevisionAck {
  id: string;
  revision: number;
}
export interface RevisionView {
  id: string;
  revision: number;
}

/** True when the same version now shows a different revision than the user acknowledged (a change this tab did not make and the user has not reviewed). */
export function hasExternalChange(ack: RevisionAck | null, current: RevisionView | null | undefined): boolean {
  return ack !== null && !!current && ack.id === current.id && ack.revision !== current.revision;
}

/** The acknowledgement to hold for `current`: a different (or first) version is acknowledged as shown; the same version keeps its acknowledgement. */
export function ackForVersion(ack: RevisionAck | null, current: RevisionView | null | undefined): RevisionAck | null {
  if (!current) return ack;
  if (ack === null || ack.id !== current.id) return { id: current.id, revision: current.revision };
  return ack;
}

/**
 * After this tab's own awaited write: the new acknowledgement is the fresh revision ONLY when it is exactly one above the acknowledged one (our single bump). Any other jump means
 * something else also changed the draft: the acknowledgement stays, and the difference is surfaced as an external change.
 */
export function ackAfterOwnWrite(ack: RevisionAck | null, fresh: RevisionView | null | undefined): RevisionAck | null {
  if (!ack || !fresh || fresh.id !== ack.id) return ack;
  return fresh.revision === ack.revision + 1 ? { id: fresh.id, revision: fresh.revision } : ack;
}
