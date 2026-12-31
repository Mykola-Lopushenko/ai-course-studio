import { describe, expect, it, beforeEach, vi } from "vitest";
import request from "supertest";

// Swap the real Prisma client for an in-memory fake (see helpers/fake-prisma.ts) -
// there is no live Postgres in the original build environment, and these tests exercise real
// HTTP requests through the real Express app/session/CSRF/cookie logic, only
// the DB layer is faked.
vi.mock("../src/lib/prisma", async () => {
  const fake = await import("./helpers/fake-prisma");
  return { prisma: fake.prisma };
});

const { createApp } = await import("../src/app");
const { resetFakeDb, db, prisma } = await import("./helpers/fake-prisma");
const { getCookie } = await import("./helpers/http");

describe("OAuth identity (mock provider)", () => {
  beforeEach(() => {
    resetFakeDb();
  });

  it("lists google as always-enabled and mock as enabled outside production", async () => {
    const app = createApp();
    const res = await request(app).get("/api/identity/providers");
    expect(res.status).toBe(200);
    expect(res.body.providers).toContain("google");
    expect(res.body.providers).toContain("mock");
  });

  it("creates a new user + personal workspace + OAuthAccount on first sign-in", async () => {
    const app = createApp();
    const res = await request(app)
      .get("/api/identity/oauth/mock/start")
      .query({ email: "new@example.com", name: "New User" });

    expect(res.status).toBe(302);
    expect(res.headers.location).toContain("/app");
    expect(getCookie(res, "session_token")).toBeDefined();
    expect(getCookie(res, "csrf_token")).toBeDefined();

    expect(db.users).toHaveLength(1);
    expect(db.workspaces).toHaveLength(1);
    expect(db.oauthAccounts).toHaveLength(1);
    expect(db.users[0].email).toBe("new@example.com");
    expect(db.oauthAccounts[0].providerAccountId).toBe(`mock-new@example.com`);
  });

  it("recognizes a returning user by (provider, providerAccountId) without creating a second workspace", async () => {
    const app = createApp();
    await request(app).get("/api/identity/oauth/mock/start").query({ email: "return@example.com" });
    await request(app).get("/api/identity/oauth/mock/start").query({ email: "return@example.com" });

    expect(db.users).toHaveLength(1);
    expect(db.workspaces).toHaveLength(1);
    expect(db.oauthAccounts).toHaveLength(1);
  });

  it("lets a signed-in user fetch /me, then rejects /me after logout", async () => {
    const app = createApp();
    const signInRes = await request(app)
      .get("/api/identity/oauth/mock/start")
      .query({ email: "me@example.com", name: "Me" });
    const sessionCookie = getCookie(signInRes, "session_token")!;

    const meRes = await request(app).get("/api/identity/me").set("Cookie", sessionCookie);
    expect(meRes.status).toBe(200);
    expect(meRes.body.user.email).toBe("me@example.com");
    expect(meRes.body.user.emailVerified).toBe(true);

    const logoutRes = await request(app).post("/api/identity/logout").set("Cookie", sessionCookie);
    expect(logoutRes.status).toBe(204);

    const meAfterLogout = await request(app).get("/api/identity/me").set("Cookie", sessionCookie);
    expect(meAfterLogout.status).toBe(401);
  });

  it("rejects /me with no session cookie", async () => {
    const app = createApp();
    const res = await request(app).get("/api/identity/me");
    expect(res.status).toBe(401);
  });

  it("does not silently link a new provider to an existing user with a matching email", async () => {
    const app = createApp();
    // Simulate a user who already has an account (e.g. from some other
    // provider) but no OAuthAccount row for "mock" yet.
    const existingUser = await prisma.user.create({ data: { email: "collision@example.com" } });
    await prisma.workspace.create({ data: { ownerId: existingUser.id, name: "Existing Workspace" } });

    const res = await request(app)
      .get("/api/identity/oauth/mock/start")
      .query({ email: "collision@example.com" });

    expect(res.status).toBe(302);
    expect(res.headers.location).toContain("error=email_collision");
    expect(getCookie(res, "session_token")).toBeUndefined();
    expect(db.users).toHaveLength(1); // no new user created
    expect(db.oauthAccounts).toHaveLength(0); // no account linked
  });
});
