import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";

vi.mock("../src/lib/prisma", async () => {
  const fake = await import("./helpers/fake-prisma");
  return { prisma: fake.prisma };
});

/**
 * Startup safeguards for authentication and session configuration. env.ts validates at module load, so every case
 * resets the module registry and imports it again with its own process.env. All values are synthetic.
 */
const STRONG = "0123456789abcdef".repeat(4);
const ORIGINAL = { ...process.env };

const loadEnv = async (values: Record<string, string | undefined>) => {
  for (const name of ["NODE_ENV", "SESSION_SECRET", "DEV_MOCK_AUTH_ENABLED"]) delete process.env[name];
  for (const [name, value] of Object.entries(values)) if (value !== undefined) process.env[name] = value;
  return (await import("../src/config/env")).env;
};

beforeEach(() => {
  vi.resetModules();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  process.env = { ...ORIGINAL };
  vi.restoreAllMocks();
});

describe("NODE_ENV must be explicit", () => {
  it.each([undefined, "", "prod", "Production", " production"])("refuses to start with NODE_ENV=%j", async (NODE_ENV) => {
    await expect(loadEnv({ NODE_ENV, SESSION_SECRET: STRONG })).rejects.toThrow(/Environment validation failed/);
  });
  it.each(["development", "test", "production"])("starts with NODE_ENV=%s", async (NODE_ENV) => {
    expect((await loadEnv({ NODE_ENV, SESSION_SECRET: STRONG })).NODE_ENV).toBe(NODE_ENV);
  });
});

describe("SESSION_SECRET", () => {
  it.each([
    ["missing", undefined],
    ["the published default", "dev-only-insecure-session-secret-change-me"],
    ["a placeholder", "please-change-me-0123456789abcdefghijklmnop"],
    ["31 characters", STRONG.slice(0, 31)],
    ["32 spaces around a short value", `abc${" ".repeat(32)}`],
    ["one repeated character", "a".repeat(64)],
  ])("production refuses a secret that is %s, without printing it", async (_name, SESSION_SECRET) => {
    const error = await loadEnv({ NODE_ENV: "production", SESSION_SECRET }).then(
      () => null,
      (e: Error) => e,
    );
    expect(error?.message).toMatch(/^SESSION_SECRET /);
    if (SESSION_SECRET) expect(error?.message).not.toContain(SESSION_SECRET);
  });
  it("production accepts a random value of 32 characters or more", async () => {
    expect((await loadEnv({ NODE_ENV: "production", SESSION_SECRET: STRONG.slice(0, 32) })).SESSION_SECRET).toHaveLength(32);
  });
  it.each(["development", "test"])("%s still works without a secret", async (NODE_ENV) => {
    expect((await loadEnv({ NODE_ENV })).SESSION_SECRET.length).toBeGreaterThan(0);
  });
});

describe("mock sign-in needs an explicit opt-in", () => {
  const startMock = async (values: Record<string, string | undefined>) => {
    await loadEnv(values);
    const { createApp } = await import("../src/app");
    const app = createApp();
    const providers = (await request(app).get("/api/identity/providers")).body.providers as string[];
    const start = await request(app).get("/api/identity/oauth/mock/start").query({ email: "someone@example.com" });
    return { listed: providers.includes("mock"), status: start.status, cookies: start.headers["set-cookie"] };
  };
  it("is unavailable in development by default: not listed, 404, no session", async () => {
    expect(await startMock({ NODE_ENV: "development" })).toEqual({ listed: false, status: 404, cookies: undefined });
  });
  it("is available in development with DEV_MOCK_AUTH_ENABLED=true", async () => {
    const r = await startMock({ NODE_ENV: "development", DEV_MOCK_AUTH_ENABLED: "true" });
    expect(r.listed).toBe(true);
    expect(r.status).toBe(302);
  });
  it("is unavailable in production", async () => {
    const r = await startMock({ NODE_ENV: "production", SESSION_SECRET: STRONG });
    expect(r).toMatchObject({ listed: false, status: 404 });
  });
  it("production refuses to start with the flag enabled", async () => {
    await expect(loadEnv({ NODE_ENV: "production", SESSION_SECRET: STRONG, DEV_MOCK_AUTH_ENABLED: "true" })).rejects.toThrow(
      /DEV_MOCK_AUTH_ENABLED must not be enabled in production/,
    );
  });
  it.each(["TRUE", "1", "yes", ""])("rejects the ambiguous flag value %j", async (DEV_MOCK_AUTH_ENABLED) => {
    await expect(loadEnv({ NODE_ENV: "development", DEV_MOCK_AUTH_ENABLED })).rejects.toThrow(/Environment validation failed/);
  });
});
