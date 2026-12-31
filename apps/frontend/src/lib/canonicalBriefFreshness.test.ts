import { describe, expect, it } from "vitest";
import { canonicalBriefFreshnessSchema, type CanonicalBriefFreshness } from "@ai-course-builder/shared";
import { freshnessFixture } from "../../tests/studioHelpers";
import { canRerunConfirmedBrief, describeBriefFreshness } from "./canonicalBriefFreshness";

const parsed = (status: Parameters<typeof freshnessFixture>[0], reasons: string[] = []): CanonicalBriefFreshness => canonicalBriefFreshnessSchema.parse(freshnessFixture(status, reasons));
const CTX = { archived: false, canRerun: true };
const view = (data: CanonicalBriefFreshness | undefined, flags: { isPending?: boolean; isError?: boolean } = {}, ctx = CTX) =>
  describeBriefFreshness({ data, isPending: flags.isPending ?? false, isError: flags.isError ?? false }, ctx);

describe("fixtures stay consistent with the real contract", () => {
  it("every freshness fixture used by the tests satisfies the shared schema", () => {
    for (const [status, reasons] of [
      ["FRESH", []],
      ["STALE", ["INTAKE_OUTDATED"]],
      ["STALE", ["INTAKE_DIVERGED"]],
      ["STALE", ["INTAKE_DIVERGED", "INTAKE_OUTDATED"]],
      ["STALE", ["DRAFT_PENDING"]],
      ["STALE", ["INTAKE_OUTDATED", "DRAFT_PENDING"]],
      ["STALE", ["INTAKE_OUTDATED", "ANALYSIS_ACTIVE"]],
      ["STALE", ["INTAKE_OUTDATED", "PUBLICATION_PENDING"]],
      ["UPDATING", ["ANALYSIS_ACTIVE"]],
      ["UPDATING", ["ANALYSIS_ACTIVE", "PUBLICATION_PENDING"]],
      ["UNKNOWN", ["INTAKE_UNREADABLE"]],
      ["NOT_AVAILABLE", ["NO_CANONICAL"]],
    ] as const) {
      expect(canonicalBriefFreshnessSchema.safeParse(freshnessFixture(status, [...reasons])).success, `${status} ${reasons.join(",")}`).toBe(true);
    }
  });
});

describe("describeBriefFreshness", () => {
  it("shows nothing while loading, for FRESH and for NOT_AVAILABLE", () => {
    expect(view(undefined, { isPending: true })).toEqual({ kind: "none" });
    expect(view(parsed("FRESH"))).toEqual({ kind: "none" });
    expect(view(parsed("NOT_AVAILABLE", ["NO_CANONICAL"]))).toEqual({ kind: "none" });
  });

  it("explains STALE + INTAKE_OUTDATED, and mentions the re-run only where it is actually offered", () => {
    const withRerun = view(parsed("STALE", ["INTAKE_OUTDATED"]));
    expect(withRerun).toMatchObject({ kind: "notice", status: "STALE", advisory: "Needs review", action: null });
    if (withRerun.kind !== "notice") throw new Error("expected a notice");
    expect(withRerun.message).toMatch(/unchanged/);
    expect(withRerun.message).toMatch(/Re-run the analysis/);
    const withoutRerun = view(parsed("STALE", ["INTAKE_OUTDATED"]), {}, { archived: false, canRerun: false });
    if (withoutRerun.kind !== "notice") throw new Error("expected a notice");
    expect(withoutRerun.message).not.toMatch(/Re-run/);
  });

  it("explains STALE + INTAKE_DIVERGED as a reconciliation need, never as 'just re-run', and offers no mutation for an archived course", () => {
    const open = view(parsed("STALE", ["INTAKE_DIVERGED"]));
    if (open.kind !== "notice") throw new Error("expected a notice");
    expect(open.title).toMatch(/reconciliation/);
    expect(open.action).toBe("edit_details");
    expect(open.message).toMatch(/re-running the analysis alone does not resolve/i);
    const archived = view(parsed("STALE", ["INTAKE_DIVERGED"]), {}, { archived: true, canRerun: true });
    if (archived.kind !== "notice") throw new Error("expected a notice");
    expect(archived.action).toBeNull();
    expect(archived.message).toMatch(/archived/);
    expect(archived.message).not.toMatch(/Review and confirm/);
  });

  it("handles DIVERGED + OUTDATED together (the divergence explanation leads)", () => {
    const both = view(parsed("STALE", ["INTAKE_DIVERGED", "INTAKE_OUTDATED"]));
    if (both.kind !== "notice") throw new Error("expected a notice");
    expect(both.title).toMatch(/reconciliation/);
    expect(both.message).toMatch(/earlier version/);
  });

  it("describes a pending draft as a draft, not as a confirmed Brief and not as intake staleness", () => {
    const draft = view(parsed("STALE", ["DRAFT_PENDING"]));
    if (draft.kind !== "notice") throw new Error("expected a notice");
    expect(draft.title).toMatch(/draft/i);
    expect(draft.message).toMatch(/hasn't been confirmed/);
    expect(draft.message).not.toMatch(/course details/i);
  });

  it("describes UPDATING by its actual reasons and never as completed", () => {
    const active = view(parsed("UPDATING", ["ANALYSIS_ACTIVE"]));
    const both = view(parsed("UPDATING", ["ANALYSIS_ACTIVE", "PUBLICATION_PENDING"]));
    const pendingOnly = view(parsed("UPDATING", ["PUBLICATION_PENDING"]));
    for (const result of [active, both, pendingOnly]) {
      if (result.kind !== "notice") throw new Error("expected a notice");
      expect(result).toMatchObject({ status: "UPDATING", advisory: "Updating", action: null });
      expect(result.message).not.toMatch(/complete|finished successfully|confirmed/i);
    }
    if (active.kind === "notice") expect(active.message).toMatch(/running/);
    if (pendingOnly.kind === "notice") expect(pendingOnly.message).toMatch(/waiting to be published/);
  });

  it("keeps UNKNOWN distinct from STALE and invents no recovery action", () => {
    const unknown = view(parsed("UNKNOWN", ["INTAKE_UNREADABLE"]));
    if (unknown.kind !== "notice") throw new Error("expected a notice");
    expect(unknown).toMatchObject({ status: "UNKNOWN", advisory: "Status unverified", action: null });
    expect(unknown.message).not.toMatch(/stale|outdated|needs review/i);
    // Semantics, not wording: it says verification is not possible, that the content is unchanged and still available, and offers no recovery.
    expect(unknown.title).toMatch(/can't be verified/);
    expect(unknown.message).toMatch(/can't verify whether the Brief is up to date/);
    expect(unknown.message).toMatch(/unchanged and still available/);
    expect(unknown.message).not.toMatch(/re-?run|review the course details|restore|confirm/i);
  });

  it("is 'unavailable' - never fresh - when the check fails with nothing cached", () => {
    expect(view(undefined, { isError: true })).toMatchObject({ kind: "unavailable" });
  });

  it("does not present a cached FRESH answer as verified when its refresh failed", () => {
    expect(view(parsed("FRESH"), { isError: true })).toMatchObject({ kind: "unavailable" });
  });

  it("marks a cached non-fresh answer whose refresh failed as cached", () => {
    expect(view(parsed("STALE", ["INTAKE_OUTDATED"]), { isError: true })).toMatchObject({ kind: "notice", cached: true });
    expect(view(parsed("STALE", ["INTAKE_OUTDATED"]))).toMatchObject({ kind: "notice", cached: false });
  });
});

describe("canRerunConfirmedBrief (recovery for a confirmed Brief)", () => {
  const can = (data: CanonicalBriefFreshness | undefined, flags: { isPending?: boolean; isError?: boolean } = {}, archived = false) =>
    canRerunConfirmedBrief({ data, isPending: flags.isPending ?? false, isError: flags.isError ?? false }, { archived });

  it("is true only for a verified STALE + INTAKE_OUTDATED answer on a course that is not archived", () => {
    expect(can(parsed("STALE", ["INTAKE_OUTDATED"]))).toBe(true);
  });

  it("is false for every other status, reason set, load state and for an archived course", () => {
    expect(can(parsed("FRESH"))).toBe(false);
    expect(can(parsed("NOT_AVAILABLE", ["NO_CANONICAL"]))).toBe(false);
    expect(can(parsed("UNKNOWN", ["INTAKE_UNREADABLE"]))).toBe(false);
    expect(can(parsed("UPDATING", ["ANALYSIS_ACTIVE"]))).toBe(false);
    expect(can(parsed("STALE", ["INTAKE_DIVERGED"]))).toBe(false);
    expect(can(parsed("STALE", ["INTAKE_DIVERGED", "INTAKE_OUTDATED"]))).toBe(false);
    expect(can(parsed("STALE", ["DRAFT_PENDING"]))).toBe(false);
    expect(can(parsed("STALE", ["INTAKE_OUTDATED", "DRAFT_PENDING"]))).toBe(false);
    expect(can(parsed("STALE", ["INTAKE_OUTDATED", "ANALYSIS_ACTIVE"]))).toBe(false);
    expect(can(parsed("STALE", ["INTAKE_OUTDATED", "PUBLICATION_PENDING"]))).toBe(false);
    expect(can(undefined)).toBe(false);
    expect(can(undefined, { isPending: true })).toBe(false);
    expect(can(parsed("STALE", ["INTAKE_OUTDATED"]), {}, true)).toBe(false);
  });

  it("is false for a cached STALE answer whose latest refresh failed (it is not newly verified)", () => {
    expect(can(parsed("STALE", ["INTAKE_OUTDATED"]), { isError: true })).toBe(false);
  });
});
