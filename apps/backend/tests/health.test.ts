import { describe, expect, it, vi } from "vitest";
import request from "supertest";

// Mock the DB check so this test doesn't require a live Postgres connection -
// it's verifying the HTTP contract (shape, status code), not connectivity.
// The real connection is exercised separately (see README "Verifying the
// database connection").
vi.mock("../src/modules/health/health.service", () => ({
  checkDatabaseConnection: vi.fn().mockResolvedValue("connected"),
}));

const { createApp } = await import("../src/app");

describe("GET /api/health", () => {
  it("returns a typed ok response matching the shared schema", async () => {
    const app = createApp();
    const res = await request(app).get("/api/health");

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      status: "ok",
      service: "ai-agent-course-builder-backend",
      database: "connected",
    });
    expect(typeof res.body.timestamp).toBe("string");
  });

  it("404s an unknown route through the shared not-found handler", async () => {
    const app = createApp();
    const res = await request(app).get("/api/does-not-exist");
    expect(res.status).toBe(404);
    expect(res.body.error.message).toContain("/api/does-not-exist");
  });
});
