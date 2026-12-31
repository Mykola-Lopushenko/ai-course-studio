import { vi } from "vitest";
import type { SourceMaterial } from "@ai-course-builder/shared";
import { jsonResponse } from "./shellHelpers";

/** Shared fixtures and a STRICT request allowlist for the Setup / Sources tests (not itself a test file). */

export const COURSE = "course-1";
const NOW = "2026-01-01T00:00:00.000Z";

export function sourceFixture(overrides: Partial<SourceMaterial> = {}): SourceMaterial {
  return {
    id: "source-1",
    courseId: COURSE,
    kind: "link",
    artifactId: null,
    url: "https://example.com/article",
    noteText: null,
    title: "Example article",
    status: "ready",
    failureReason: null,
    createdAt: NOW,
    ...overrides,
  };
}

export type SourceOperation = "list" | "link" | "note" | "upload" | "delete";

export interface SourcesApiConfig {
  sources?: SourceMaterial[];
  /** HTTP status to answer an operation with (a failure), plus an optional server message. */
  fail?: Partial<Record<SourceOperation, number>>;
  failMessage?: string;
  /** Operations that stay pending until `release(op)` is called. */
  hold?: SourceOperation[];
}

export interface RecordedRequest {
  method: string;
  path: string;
  body: Record<string, unknown> | null;
}

/**
 * Answers only the source endpoints of COURSE. Every other request is recorded in `unexpected` (and answered 404) so a
 * test can assert it is empty. Mutations change `state.sources`, so a following list refetch shows the real outcome.
 */
export function stubSourcesApi(config: SourcesApiConfig = {}) {
  const requests: RecordedRequest[] = [];
  const unexpected: string[] = [];
  const state = { sources: [...(config.sources ?? [])], nextId: 1 };
  const holds = new Map<SourceOperation, () => void>();
  const base = `/api/courses/${COURSE}/sources`;

  const failure = (operation: SourceOperation): Response | null => {
    const status = config.fail?.[operation];
    return status ? jsonResponse({ error: { message: config.failMessage ?? "Something specific went wrong" } }, status) : null;
  };
  const waitIfHeld = async (operation: SourceOperation) => {
    if (!config.hold?.includes(operation)) return;
    await new Promise<void>((resolve) => holds.set(operation, resolve));
  };

  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input), "http://localhost");
    const method = (init?.method ?? "GET").toUpperCase();
    const path = url.pathname;
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : null;
    requests.push({ method, path, body });

    if (method === "GET" && path === base) {
      await waitIfHeld("list");
      return failure("list") ?? jsonResponse({ sources: state.sources });
    }
    if (method === "POST" && path === `${base}/link`) {
      await waitIfHeld("link");
      const failed = failure("link");
      if (failed) return failed;
      const source = sourceFixture({ id: `new-${state.nextId++}`, kind: "link", url: String(body?.url), title: (body?.title as string | undefined) ?? null });
      state.sources = [source, ...state.sources];
      return jsonResponse({ source }, 201);
    }
    if (method === "POST" && path === `${base}/note`) {
      await waitIfHeld("note");
      const failed = failure("note");
      if (failed) return failed;
      const source = sourceFixture({ id: `new-${state.nextId++}`, kind: "note", url: null, title: null, noteText: String(body?.noteText) });
      state.sources = [source, ...state.sources];
      return jsonResponse({ source }, 201);
    }
    if (method === "POST" && path === `${base}/upload`) {
      await waitIfHeld("upload");
      const failed = failure("upload");
      if (failed) return failed;
      const source = sourceFixture({
        id: `new-${state.nextId++}`,
        kind: "upload",
        url: null,
        title: String(body?.fileName),
        fileName: String(body?.fileName),
        fileSize: 5,
        mimeType: String(body?.mimeType),
      });
      state.sources = [source, ...state.sources];
      return jsonResponse({ source }, 201);
    }
    const deleteMatch = new RegExp(`^${base}/([^/]+)$`).exec(path);
    if (method === "DELETE" && deleteMatch) {
      await waitIfHeld("delete");
      const failed = failure("delete");
      if (failed) return failed;
      state.sources = state.sources.filter((source) => source.id !== deleteMatch[1]);
      return { ok: true, status: 204, json: async () => undefined } as Response;
    }

    unexpected.push(`${method} ${path}`);
    return jsonResponse({ error: { message: "not allowed in this test" } }, 404);
  });
  vi.stubGlobal("fetch", fn);

  return {
    fn,
    requests,
    unexpected,
    state,
    /** Requests matching a method and a path suffix, e.g. `calls("POST", "/link")`. */
    calls: (method: string, suffix = "") => requests.filter((request) => request.method === method && request.path.endsWith(suffix) && request.path.startsWith(base)),
    release: (operation: SourceOperation) => holds.get(operation)?.(),
  };
}
