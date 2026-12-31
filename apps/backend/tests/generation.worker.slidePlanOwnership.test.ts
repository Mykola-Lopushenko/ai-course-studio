import { describe, expect, it, vi } from "vitest";

/**
 * R3-4C.5: the durable ownership fence and the gated spend-maintenance hook in generation.worker.ts. Same fake-prisma harness as
 * generation.worker.staleRecovery.test.ts. No database, no network.
 */
vi.mock("../src/lib/prisma", async () => {
  const fake = await import("./helpers/fake-prisma");
  return { prisma: fake.prisma };
});

const { ownedRunningWhere, installSpendMaintenancePort, runSpendMaintenance } = await import("../src/modules/generation/generation.worker");
const { SLIDE_PLAN_GENERATION_STAGE } = await import("@ai-course-builder/shared");

const claimedAt = new Date("2026-11-25T10:00:00.000Z");
const job = (over: Record<string, unknown>) => ({ id: "j1", stage: SLIDE_PLAN_GENERATION_STAGE, lockedBy: "worker-1", claimedAt, ...over }) as any;

describe("slide_plan durable ownership fence", () => {
  it("a slide_plan terminal write is pinned to the exact claim (lockedBy + claimedAt), so a superseded worker matches zero rows", () => {
    expect(ownedRunningWhere(job({}))).toEqual({ id: "j1", status: "RUNNING", lockedBy: "worker-1", claimedAt });
  });
  it("other stages keep the historical status-only guard", () => {
    expect(ownedRunningWhere(job({ stage: "brief_analysis" }))).toEqual({ id: "j1", status: "RUNNING" });
  });
  it("a slide_plan job without a recorded claim never widens the guard beyond status", () => {
    expect(ownedRunningWhere(job({ claimedAt: null }))).toEqual({ id: "j1", status: "RUNNING" });
  });
});

describe("spend maintenance hook (Decision I: independent of production readiness)", () => {
  it("sweeps through an installed port even though production execution is not ready, and is a no-op without one", async () => {
    expect(await runSpendMaintenance()).toBe(0); // no port installed
    let calls = 0;
    installSpendMaintenancePort({ expireInFlightAuthorizations: async () => { calls++; return { expiredAttemptIds: ["x", "y"] }; } });
    expect(await runSpendMaintenance()).toBe(2);
    expect(calls).toBe(1);
    installSpendMaintenancePort(undefined);
  });
});
