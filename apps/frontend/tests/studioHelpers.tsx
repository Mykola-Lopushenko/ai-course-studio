import { vi } from "vitest";
import type { CourseDetail } from "@ai-course-builder/shared";
import { jsonResponse, USER } from "./shellHelpers";

/** Shared fixtures for the UX-3B.3 Course Studio tests (not itself a test file). */

export const COURSE_ID = "course-1";
const NOW = "2026-01-01T00:00:00.000Z";

export function courseFixture(overrides: Partial<CourseDetail> = {}): CourseDetail {
  return {
    id: COURSE_ID,
    workspaceId: "w1",
    title: "Intro to Machine Learning",
    status: "in_progress",
    language: "English",
    format: null,
    currentStage: null,
    description: "Learn the basics of machine learning.",
    targetAudience: null,
    estimatedLengthHours: 5,
    destinationPlatform: "udemy",
    intakeDraft: null,
    intakeCompletedAt: NOW,
    archivedAt: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

export interface ModuleSpec {
  id: string;
  title: string;
  reviewStatus?: "pending" | "approved";
  lessons: { id: string; title: string }[];
}

export const TWO_MODULES: ModuleSpec[] = [
  {
    id: "module-1",
    title: "Foundations of Machine Learning and Its Everyday Applications",
    reviewStatus: "approved",
    lessons: [
      { id: "lesson-1", title: "What is machine learning, really, and why does it matter?" },
      { id: "lesson-2", title: "Types of learning" },
    ],
  },
  { id: "module-2", title: "Evaluating models", lessons: [{ id: "lesson-3", title: "Metrics" }] },
];

export function outlineFixture(status: string, modules: ModuleSpec[]) {
  return {
    id: "outline-1",
    courseId: COURSE_ID,
    version: 1,
    canonicalBriefVersionId: "brief-1",
    researchRunId: null,
    strategyVersionId: null,
    title: "Course outline",
    summary: null,
    status,
    totalDuration: null,
    createdAt: NOW,
    modules: modules.map((module, moduleIndex) => ({
      id: module.id,
      outlineVersionId: "outline-1",
      order: moduleIndex + 1,
      title: module.title,
      objective: null,
      duration: null,
      reviewStatus: module.reviewStatus ?? "pending",
      lessons: module.lessons.map((lesson, lessonIndex) => ({
        id: lesson.id,
        moduleId: module.id,
        order: lessonIndex + 1,
        title: lesson.title,
        objective: null,
        duration: null,
        reviewStatus: "pending",
        topics: [],
      })),
    })),
  };
}

/**
 * A freshness answer that satisfies the shared canonicalBriefFreshnessSchema (the reasons drive every dependent field, exactly as the backend derives
 * them), so fixtures can never describe a state the real endpoint cannot produce.
 */
export function freshnessFixture(
  status: "FRESH" | "STALE" | "UPDATING" | "UNKNOWN" | "NOT_AVAILABLE",
  reasons: string[] = [],
  overrides: Record<string, unknown> = {},
) {
  const hasCanonical = !reasons.includes("NO_CANONICAL");
  return {
    schemaVersion: 1,
    status,
    checkedAt: NOW,
    currentCanonical: hasCanonical ? { id: "brief-1", version: 1, confirmedAt: NOW } : null,
    reasons,
    provenance: hasCanonical ? { status: "VERIFIED", unknownReason: null } : { status: "UNKNOWN", unknownReason: "NOT_RECORDED" },
    analysis: { activeJobCount: reasons.includes("ANALYSIS_ACTIVE") ? 1 : 0, publicationPending: reasons.includes("PUBLICATION_PENDING") },
    anomalies: [],
    ...overrides,
  };
}

export interface StudioApiConfig {
  /** The advisory Brief freshness: omitted = FRESH; "error" = 500; "malformed" = a body that breaks the shared schema; an object = that answer. */
  freshness?: ReturnType<typeof freshnessFixture> | "error" | "malformed";
  course?: Partial<CourseDetail>;
  /** "error": the course request fails (500); "not_found": it answers 404. */
  courseResult?: "ok" | "error" | "not_found";
  brief?: "approved" | "needs_review" | null;
  /**
   * The Brief's PERSISTED `version` and the server's USER-FACING `displayNumber` (default 1 and 1). They differ after versions are removed from history: persisted 7 / display 1 is the real
   * state behind the browser defect (the persisted number keeps counting removed versions). The API shows both, as the server does.
   */
  briefNumbers?: { version: number; displayNumber: number };
  /** "error": the version history request fails (500); "omits_confirmed": it answers a snapshot that does not list the Brief (e.g. one read before the confirmation). Default: "ok". */
  briefHistory?: "ok" | "error" | "omits_confirmed";
  /** The latest research run: "stale" is "Superseded by a newer brief" in the stage's own note. */
  research?: "complete" | "stale" | null;
  /** The research run's OWN persisted version (default 1). Downstream stages number themselves independently of the Brief. */
  researchVersion?: number;
  strategy?: "approved" | "pending" | "stale" | null;
  outline?: string | null;
  /** "error": the current-outline request fails (500), so the outline stage state is unknown. */
  outlineResult?: "ok" | "error";
  modules?: ModuleSpec[];
  /** Script status per lesson id (null/absent: no script yet). */
  scripts?: Record<string, string | null>;
}

/**
 * A STRICT allowlist for the Course Studio: only the requests the shell, the studio pages and the (stubbed) stages are
 * entitled to make. Anything else is recorded in `unexpected` (and answered 404) so a test can assert it is empty.
 * `requests` lists every call as "METHOD /path".
 */
export function stubStudioApi(config: StudioApiConfig = {}) {
  const requests: string[] = [];
  const unexpected: string[] = [];
  const state = { archived: false };
  const course = () => courseFixture({ ...config.course, ...(state.archived ? { status: "archived" as const } : {}) });

  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const method = (init?.method ?? "GET").toUpperCase();
    const path = url.pathname;
    const key = `${method} ${path}`;
    requests.push(key);
    const base = `/api/courses/${COURSE_ID}`;

    if (method === "GET" && path === "/api/identity/me") return jsonResponse({ user: USER });
    if (method === "GET" && path === "/api/billing/balance") {
      return jsonResponse({ balance: { availableCredits: 340, reservedCredits: 0, updatedAt: NOW } });
    }
    if (method === "GET" && path === "/api/courses") return jsonResponse({ courses: [] });
    // The ordinary (non-course) sidebar footer mounts <HealthStatus/> in DEV builds, which is the Vitest default.
    // Exact method + path with the shared HealthResponse shape; the course-studio sidebar does not request it.
    if (method === "GET" && path === "/api/health") return jsonResponse({ status: "ok", database: "connected" });
    if (method === "GET" && path === base) {
      if (config.courseResult === "error") return jsonResponse({ error: { message: "boom" } }, 500);
      if (config.courseResult === "not_found") return jsonResponse({ error: { message: "Course not found" } }, 404);
      return jsonResponse({ course: course() });
    }
    if (method === "GET" && path === `${base}/canonical-brief/current`) {
      const brief =
        config.brief === "approved"
          ? { id: "brief-1", status: "approved", version: config.briefNumbers?.version ?? 1, recommendationDecisions: [], clarificationQuestions: [] }
          : config.brief === "needs_review"
            ? { id: "brief-1", status: "draft", version: config.briefNumbers?.version ?? 1, recommendationDecisions: [{ action: "pending" }], clarificationQuestions: [] }
            : null;
      return jsonResponse({ canonicalBrief: brief });
    }
    // The Overview's Brief preview (UX-3C.5C): the version history (which version is the confirmed one / the waiting draft) and the confirmed version's own content. Read-only.
    if (method === "GET" && path === `${base}/canonical-brief/versions`) {
      if (config.briefHistory === "error") return jsonResponse({ error: { message: "boom" } }, 500);
      const summary = (id: string, status: string, role: string) => ({ id, version: config.briefNumbers?.version ?? 1, displayNumber: config.briefNumbers?.displayNumber ?? 1, canRemoveFromHistory: false, status, role, revision: 1, basisBriefVersionId: "intake-1", createdAt: NOW, confirmedAt: status === "approved" ? NOW : null, discardedAt: null, seedSource: null, hasUnresolvedConflict: false });
      const versions = config.briefHistory === "omits_confirmed" ? [] : config.brief === "approved" ? [summary("brief-1", "approved", "current_confirmed")] : config.brief === "needs_review" ? [summary("brief-1", "in_review", "active_draft")] : [];
      return jsonResponse({
        history: {
          currentConfirmedId: config.brief === "approved" && config.briefHistory !== "omits_confirmed" ? "brief-1" : null,
          activeDraftId: config.brief === "needs_review" && config.briefHistory !== "omits_confirmed" ? "brief-1" : null,
          latestId: versions[0]?.id ?? null,
          versions,
          truncated: false,
          nextBefore: null,
          nextDraftDisplayNumber: 2,
          historyToken: "tok-1",
          supplementalVersionIds: [],
          capabilities: { aiOutcomes: { available: false, reason: "GATED" } },
        },
      });
    }
    if (method === "GET" && path === `${base}/canonical-brief/versions/brief-1`) {
      return jsonResponse({ canonicalBrief: { id: "brief-1", courseId: COURSE_ID, version: config.briefNumbers?.version ?? 1, revision: 1, status: config.brief === "needs_review" ? "in_review" : "approved", contentJson: {}, aiAnalysisJson: null, recommendationDecisions: [], clarificationQuestions: [], basisBriefVersionId: "intake-1", seedProvenance: null, discardedAt: null, confirmedAt: config.brief === "needs_review" ? null : NOW, createdAt: NOW } });
    }
    if (method === "GET" && path === `${base}/canonical-brief/freshness`) {
      if (config.freshness === "error") return jsonResponse({ error: { message: "boom" } }, 500);
      if (config.freshness === "malformed") return jsonResponse({ freshness: { status: "SOMETHING_NEW" } });
      return jsonResponse({ freshness: config.freshness ?? freshnessFixture("FRESH") });
    }
    if (method === "GET" && path === `${base}/research-runs`) {
      return jsonResponse({ runs: config.research ? [{ id: "run-1", courseId: COURSE_ID, version: config.researchVersion ?? 1, status: config.research === "stale" ? "stale" : "succeeded" }] : [] });
    }
    if (method === "GET" && path === `${base}/strategy-versions`) {
      const versions = config.strategy
        ? [{ id: "strategy-1", courseId: COURSE_ID, version: 1, approvalStatus: config.strategy, options: [] }]
        : [];
      return jsonResponse({ versions });
    }
    if (method === "GET" && path === `${base}/outline-versions/current`) {
      if (config.outlineResult === "error") return jsonResponse({ error: { message: "boom" } }, 500);
      return jsonResponse({ outline: config.outline ? outlineFixture(config.outline, config.modules ?? TWO_MODULES) : null });
    }
    const scriptMatch = new RegExp(`^${base}/lessons/([^/]+)/scripts/current$`).exec(path);
    if (method === "GET" && scriptMatch) {
      const status = config.scripts?.[scriptMatch[1]] ?? null;
      return jsonResponse({
        script: status ? { id: `script-${scriptMatch[1]}`, courseId: COURSE_ID, lessonId: scriptMatch[1], version: 1, status } : null,
      });
    }
    if (method === "POST" && path === `${base}/archive`) {
      state.archived = true;
      return jsonResponse({ course: course() });
    }
    if (method === "POST" && path === `${base}/restore`) {
      state.archived = false;
      return jsonResponse({ course: course() });
    }
    if (method === "DELETE" && path === base) return { ok: true, status: 204, json: async () => undefined } as Response;

    unexpected.push(key);
    return jsonResponse({ error: { message: "not allowed in this test" } }, 404);
  });
  vi.stubGlobal("fetch", fn);
  const count = (fragment: string, method?: string) =>
    requests.filter((request) => request.includes(fragment) && (!method || request.startsWith(`${method} `))).length;
  return { fn, requests, unexpected, count };
}
