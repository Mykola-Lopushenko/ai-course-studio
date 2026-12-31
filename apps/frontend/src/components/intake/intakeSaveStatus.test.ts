import { describe, expect, it } from "vitest";
import { deriveSaveStatus } from "./intakeSaveStatus";

const base = { mode: "new" as const, busy: false, dirty: false, confirmedSave: false, lastAttempt: "none" as const };

describe("deriveSaveStatus (UX-3C.5B H1)", () => {
  it("is idle (says nothing) before anything was saved", () => {
    expect(deriveSaveStatus(base)).toEqual({ kind: "idle", text: "", failure: null });
  });

  it("says 'All changes saved' only after a confirmed save with no pending changes", () => {
    expect(deriveSaveStatus({ ...base, confirmedSave: true })).toMatchObject({ kind: "saved", text: "All changes saved" });
    expect(deriveSaveStatus({ ...base, confirmedSave: false }).kind).toBe("idle");
  });

  it("never says saved in edit mode, even after a confirmed request", () => {
    expect(deriveSaveStatus({ ...base, mode: "edit", confirmedSave: true }).kind).toBe("idle");
  });

  it("reports unsaved changes while dirty, even after an earlier confirmed save", () => {
    expect(deriveSaveStatus({ ...base, dirty: true, confirmedSave: true })).toMatchObject({ kind: "unsaved", text: "Unsaved changes", failure: null });
  });

  it("reports saving while busy, with text that differs from the buttons' 'Saving...' label", () => {
    const progress = deriveSaveStatus({ ...base, busy: true, dirty: true });
    const changes = deriveSaveStatus({ ...base, mode: "edit", busy: true, dirty: true });
    expect(progress).toMatchObject({ kind: "saving", text: "Saving your progress" });
    expect(changes).toMatchObject({ kind: "saving", text: "Saving your changes" });
  });

  it("keeps 'Unsaved changes' and adds a failure line after a failed attempt", () => {
    const status = deriveSaveStatus({ ...base, dirty: true, confirmedSave: true, lastAttempt: "failed" });
    expect(status.kind).toBe("unsaved");
    expect(status.failure).toMatch(/didn't go through/);
  });

  it("says the outcome could not be confirmed (not that it failed) when it is uncertain", () => {
    const status = deriveSaveStatus({ ...base, dirty: true, lastAttempt: "unconfirmed" });
    expect(status.failure).toMatch(/couldn't confirm/);
  });

  it("never claims saved while a failure is outstanding", () => {
    expect(deriveSaveStatus({ ...base, confirmedSave: true, lastAttempt: "failed" }).kind).not.toBe("saved");
  });
});
