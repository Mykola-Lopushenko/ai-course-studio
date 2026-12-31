import { describe, expect, it } from "vitest";
import { ackAfterOwnWrite, ackForVersion, hasExternalChange } from "./briefRevisionGuard";

/** UX-3C.5CD.FIX2 (item 1). Deterministic: a background refetch can never silently re-base a local action. Authored without execution. */
describe("revision acknowledgement", () => {
  const shown = { id: "V1", revision: 3 };
  it("the first display acknowledges what is shown; another version starts a new acknowledgement", () => {
    expect(ackForVersion(null, shown)).toEqual({ id: "V1", revision: 3 });
    expect(ackForVersion({ id: "V0", revision: 9 }, shown)).toEqual({ id: "V1", revision: 3 });
  });
  it("a refetch that delivers a newer revision is an EXTERNAL change, not an acknowledgement", () => {
    const ack = ackForVersion(null, shown);
    const refetched = { id: "V1", revision: 4 };
    expect(ackForVersion(ack, refetched)).toEqual({ id: "V1", revision: 3 }); // unchanged
    expect(hasExternalChange(ack, refetched)).toBe(true);
    expect(hasExternalChange(ack, shown)).toBe(false);
  });
  it("our own single write advances the acknowledgement by exactly one", () => {
    expect(ackAfterOwnWrite({ id: "V1", revision: 3 }, { id: "V1", revision: 4 })).toEqual({ id: "V1", revision: 4 });
  });
  it("own write + another tab's write (a jump of two) keeps the acknowledgement, so the change is surfaced", () => {
    const ack = { id: "V1", revision: 3 };
    const after = ackAfterOwnWrite(ack, { id: "V1", revision: 5 });
    expect(after).toEqual(ack);
    expect(hasExternalChange(after, { id: "V1", revision: 5 })).toBe(true);
  });
  it("an unrelated version or missing data never moves it", () => {
    const ack = { id: "V1", revision: 3 };
    expect(ackAfterOwnWrite(ack, { id: "V2", revision: 4 })).toEqual(ack);
    expect(ackAfterOwnWrite(ack, null)).toEqual(ack);
    expect(hasExternalChange(null, shown)).toBe(false);
    expect(hasExternalChange(ack, { id: "V2", revision: 9 })).toBe(false);
  });
});
