import { vi } from "vitest";
import { render } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { Link, MemoryRouter, Route, Routes } from "react-router-dom";
import type { CourseDetail, CourseIntakeDraft } from "@ai-course-builder/shared";
import { CourseIntakeWizard } from "@/components/CourseIntakeWizard";
import { CourseIntakeWizardPage } from "@/routes/CourseIntakeWizardPage";
import { COURSE_ID, courseFixture } from "./studioHelpers";
import { LocationProbe, jsonResponse, makeClient } from "./shellHelpers";

/** Fixtures, a STRICT request allowlist and render helpers for the Course Intake wizard tests (not itself a test file). */

export { COURSE_ID };

/** A brand-new quick-created course: only a title exists. */
export const NEW_COURSE = courseFixture({
  title: "Contracts for Freelancers",
  language: "English",
  description: null,
  estimatedLengthHours: null,
  destinationPlatform: null,
  intakeDraft: null,
  intakeCompletedAt: null,
  status: "draft",
});

export const VALID_DRAFT: CourseIntakeDraft = {
  audienceAndGoals: { audienceExpertiseLevel: "beginner", learningOutcomes: ["Read a contract"] },
  styleAndConstraints: { teachingStyle: "Practical" },
};

/** An unfinished intake whose every required answer is present. */
export const VALID_COURSE = courseFixture({
  title: "Contracts for Freelancers",
  language: "English",
  description: "Learn to read client contracts.",
  estimatedLengthHours: 4,
  destinationPlatform: "udemy",
  targetAudience: "Freelance designers",
  format: null,
  intakeDraft: VALID_DRAFT,
  intakeCompletedAt: null,
  status: "draft",
});

/** Revision tokens in the backend's v1 shape (the frontend treats them as opaque). */
export const REVISION_A = `v1.snap-a.${"a".repeat(64)}`;
export const REVISION_B = `v1.snap-b.${"b".repeat(64)}`;
export const SNAPSHOT = { version: 1, createdAt: "2026-01-02T00:00:00.000Z" };

type IntakeMeta = NonNullable<CourseDetail["intake"]>;
export const IN_SYNC_META = { syncState: "in_sync", revision: REVISION_A, snapshot: SNAPSHOT } as IntakeMeta;
export const DIVERGED_META = { syncState: "diverged", revision: REVISION_A, snapshot: SNAPSHOT } as IntakeMeta;
export const NO_SNAPSHOT_META = { syncState: "no_snapshot", revision: REVISION_A, snapshot: null } as IntakeMeta;
export const SNAPSHOT_UNREADABLE_META = { syncState: "snapshot_unreadable", revision: REVISION_A, snapshot: SNAPSHOT } as IntakeMeta;
export const LIVE_UNREADABLE_META = { syncState: "live_unreadable", revision: null, snapshot: null } as IntakeMeta;

/** The same course with a finished intake (edit mode), in sync with its snapshot. */
export const COMPLETED_COURSE = courseFixture({
  ...VALID_COURSE,
  intakeCompletedAt: "2026-01-02T00:00:00.000Z",
  status: "in_progress",
  intake: IN_SYNC_META,
});

export type IntakeOperation = "patch" | "complete" | "get" | "put";

export interface IntakeApiConfig {
  course: CourseDetail;
  /** HTTP status to answer an operation with (a failure). Mutable: a test can clear it before retrying. */
  fail?: Partial<Record<IntakeOperation, number>>;
  /** A stable backend `error.code` to send with the failure above (the legacy writers' COURSE_ARCHIVED / INTAKE_ALREADY_COMPLETED). */
  failCode?: Partial<Record<IntakeOperation, string>>;
  /** Operations that stay pending until `release(op)` is called. */
  hold?: IntakeOperation[];
  /** PUT /intake/completed: answer with this stable error code instead of success. Mutable. */
  putError?: { status: number; code: string } | null;
  /** PUT /intake/completed: the outcome of a successful answer (default "saved"). */
  putOutcome?: "saved" | "reconciled" | "unchanged";
  /** PUT /intake/completed: reject the request with a network failure. */
  putNetworkError?: boolean;
}

export interface RecordedIntakeRequest {
  method: string;
  path: string;
  body: Record<string, unknown> | null;
}

function mergeCourse(course: CourseDetail, patch: Record<string, unknown>): CourseDetail {
  const next = { ...course } as Record<string, unknown>;
  for (const key of ["title", "description", "targetAudience", "estimatedLengthHours", "destinationPlatform", "format", "language"]) {
    if (patch[key] !== undefined) next[key] = patch[key];
  }
  const incoming = patch.intakeDraft as Record<string, Record<string, unknown>> | undefined;
  if (incoming) {
    const existing = (course.intakeDraft ?? {}) as Record<string, Record<string, unknown>>;
    next.intakeDraft = Object.fromEntries(
      ["basics", "audienceAndGoals", "styleAndConstraints", "researchAndSources"].map((section) => [section, { ...existing[section], ...incoming[section] }]),
    );
  }
  return next as unknown as CourseDetail;
}

/**
 * Answers only the intake endpoints of COURSE_ID (and the course read). Any other request is recorded in `unexpected` and
 * answered 404, so a test asserts `unexpected` is empty (the assertion, not the 404, is what fails the test).
 */
export function stubIntakeApi(config: IntakeApiConfig) {
  const requests: RecordedIntakeRequest[] = [];
  const unexpected: string[] = [];
  const state = { course: config.course };
  const holds = new Map<IntakeOperation, () => void>();
  const base = `/api/courses/${COURSE_ID}`;

  const failure = (operation: IntakeOperation): Response | null => {
    const status = config.fail?.[operation];
    const code = config.failCode?.[operation];
    return status ? jsonResponse({ error: { message: "internal detail that must not reach the screen", ...(code ? { code } : {}) } }, status) : null;
  };
  const waitIfHeld = async (operation: IntakeOperation) => {
    if (!config.hold?.includes(operation)) return;
    await new Promise<void>((resolve) => holds.set(operation, resolve));
  };

  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input), "http://localhost");
    const method = (init?.method ?? "GET").toUpperCase();
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : null;
    requests.push({ method, path: url.pathname, body });

    if (method === "GET" && url.pathname === base) return failure("get") ?? jsonResponse({ course: state.course });
    if (method === "PATCH" && url.pathname === `${base}/intake`) {
      await waitIfHeld("patch");
      const failed = failure("patch");
      if (failed) return failed;
      state.course = mergeCourse(state.course, body ?? {});
      return jsonResponse({ course: state.course });
    }
    if (method === "POST" && url.pathname === `${base}/intake/complete`) {
      await waitIfHeld("complete");
      const failed = failure("complete");
      if (failed) return failed;
      state.course = { ...mergeCourse(state.course, body ?? {}), intakeCompletedAt: "2026-02-01T00:00:00.000Z" };
      return jsonResponse({ course: state.course });
    }
    if (method === "PUT" && url.pathname === `${base}/intake/completed`) {
      await waitIfHeld("put");
      if (config.putNetworkError) throw new TypeError("Failed to fetch");
      const failed = failure("put");
      if (failed) return failed;
      if (config.putError) return jsonResponse({ error: { code: config.putError.code, message: "internal detail that must not reach the screen" } }, config.putError.status);
      const state_ = (body?.state ?? {}) as { basics?: Record<string, unknown>; audienceAndGoals?: Record<string, unknown> };
      state.course = mergeCourse(state.course, { ...(state_.basics ?? {}), targetAudience: state_.audienceAndGoals?.targetAudience });
      // The real backend serves the NEW revision from GET /courses/:id after a successful PUT (it is derived from the live data),
      // so the stored course must carry it too; otherwise the refetch that follows a save would restore the old one.
      const intake = { syncState: "in_sync", revision: REVISION_B, snapshot: SNAPSHOT } as IntakeMeta;
      state.course = { ...state.course, intake };
      const { intake: _omitted, ...course } = state.course as CourseDetail & { intake?: unknown };
      void _omitted;
      return jsonResponse({ outcome: config.putOutcome ?? "saved", course, intake });
    }
    unexpected.push(`${method} ${url.pathname}`);
    return jsonResponse({ error: { message: "not allowed in this test" } }, 404);
  });
  vi.stubGlobal("fetch", fn);

  return {
    fn,
    requests,
    unexpected,
    state,
    patches: () => requests.filter((request) => request.method === "PATCH"),
    completes: () => requests.filter((request) => request.method === "POST" && request.path.endsWith("/intake/complete")),
    puts: () => requests.filter((request) => request.method === "PUT"),
    gets: () => requests.filter((request) => request.method === "GET"),
    release: (operation: IntakeOperation) => holds.get(operation)?.(),
  };
}

function Destinations() {
  return (
    <>
      <Route path="/app/courses" element={<p>Course library</p>} />
      <Route path="/app/courses/:id" element={<p>Course overview</p>} />
      <Route path="/app/courses/:id/setup" element={<p>Course setup</p>} />
      <Route path="/app/elsewhere" element={<p>Somewhere else in the app</p>} />
    </>
  );
}

/**
 * Renders the wizard (given a loaded course) with the route targets the wizard navigates to. `client` is returned so a test
 * can look at the query cache; a link named "Leave the wizard" stands in for the app's own navigation.
 */
export function renderWizard(config: IntakeApiConfig) {
  const api = stubIntakeApi(config);
  const client = makeClient();
  const utils = render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[`/app/courses/${COURSE_ID}/intake`]}>
        <Link to="/app/elsewhere">Leave the wizard</Link>
        <Routes>
          <Route path="/app/courses/:id/intake" element={<CourseIntakeWizard course={config.course} />} />
          {Destinations()}
        </Routes>
        <LocationProbe />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { api, client, ...utils };
}

/** Renders the real route page, which loads the course through the API first. */
export function renderWizardPage(config: IntakeApiConfig) {
  const api = stubIntakeApi(config);
  const utils = render(
    <QueryClientProvider client={makeClient()}>
      <MemoryRouter initialEntries={[`/app/courses/${COURSE_ID}/intake`]}>
        <Routes>
          <Route path="/app/courses/:id/intake" element={<CourseIntakeWizardPage />} />
          {Destinations()}
        </Routes>
        <LocationProbe />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { api, ...utils };
}
