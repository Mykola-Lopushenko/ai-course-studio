import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, apiFetch } from "./api-client";

/** A4-M1-D3. The structured backend error code survives apiFetch; everything that existed before (status, message, success path) is unchanged. */

const reply = (status: number, json: () => Promise<unknown>) =>
  ({ ok: status >= 200 && status < 300, status, json }) as Response;

function stubFetch(response: Response) {
  vi.stubGlobal("fetch", vi.fn(async () => response));
}

async function failure(path = "/api/x"): Promise<ApiError> {
  try {
    await apiFetch(path);
  } catch (err) {
    return err as ApiError;
  }
  throw new Error("expected apiFetch to throw");
}

describe("ApiError", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("keeps the original two-argument constructor working, with no code", () => {
    const e = new ApiError(404, "Not found");
    expect(e).toBeInstanceOf(Error);
    expect(e.name).toBe("ApiError");
    expect(e.status).toBe(404);
    expect(e.message).toBe("Not found");
    expect(e.code).toBeNull();
  });

  it("accepts an optional code and normalises an empty or missing one to null", () => {
    expect(new ApiError(503, "m", "SLIDE_PLAN_UNAVAILABLE").code).toBe("SLIDE_PLAN_UNAVAILABLE");
    expect(new ApiError(503, "m", "").code).toBeNull();
    expect(new ApiError(503, "m", null).code).toBeNull();
    expect(new ApiError(503, "m", undefined).code).toBeNull();
  });

  it("apiFetch carries the backend's error.code with the unchanged status and message", async () => {
    stubFetch(reply(409, async () => ({ error: { message: "A slide plan is already being generated", code: "ACTIVE_JOB_EXISTS" } })));
    const e = await failure();
    expect(e).toBeInstanceOf(ApiError);
    expect(e.status).toBe(409);
    expect(e.message).toBe("A slide plan is already being generated");
    expect(e.code).toBe("ACTIVE_JOB_EXISTS");
  });

  it("handles responses without a code (the common case) exactly as before", async () => {
    stubFetch(reply(402, async () => ({ error: { message: "Insufficient credits" } })));
    const e = await failure();
    expect(e.status).toBe(402);
    expect(e.message).toBe("Insufficient credits");
    expect(e.code).toBeNull();
  });

  it("ignores a code that is not a string, and never exposes other body fields", async () => {
    stubFetch(reply(400, async () => ({ error: { message: "bad", code: { nested: true }, stack: "secret stack", detail: "internal" } })));
    const e = await failure();
    expect(e.code).toBeNull();
    expect(JSON.stringify({ ...e, message: e.message })).not.toMatch(/secret stack|internal/);
    stubFetch(reply(400, async () => ({ error: { message: "bad", code: 42 } })));
    expect((await failure()).code).toBeNull();
  });

  it("falls back to the generic message and a null code for malformed or non-JSON error bodies", async () => {
    stubFetch(reply(502, async () => Promise.reject(new SyntaxError("Unexpected token <"))));
    const e1 = await failure("/api/gateway");
    expect(e1.status).toBe(502);
    expect(e1.message).toBe("Request to /api/gateway failed");
    expect(e1.code).toBeNull();
    for (const body of [null, "text", 7, [], { error: "flat" }, { error: null }]) {
      stubFetch(reply(500, async () => body));
      const e = await failure("/api/y");
      expect(e.status).toBe(500);
      expect(e.message).toBe("Request to /api/y failed");
      expect(e.code).toBeNull();
    }
  });

  it("does not change the success path", async () => {
    stubFetch(reply(200, async () => ({ ok: true })));
    await expect(apiFetch<{ ok: boolean }>("/api/ok")).resolves.toEqual({ ok: true });
  });
});
