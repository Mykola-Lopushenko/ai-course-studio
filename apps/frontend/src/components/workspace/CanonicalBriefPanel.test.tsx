import { render, screen, waitFor, fireEvent, within, act } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CanonicalBriefPanel } from "./CanonicalBriefPanel";
import { freshnessFixture } from "../../../tests/studioHelpers";

/**
 * The blueprint DISCLOSURES (accordion headers). The approved editorial redesign adds a section index (side navigation and a mobile tab strip) whose buttons intentionally repeat the
 * same labels, so a name alone is ambiguous; a disclosure is identified by its aria-expanded state. Behavioural assertions on the disclosures are unchanged.
 */
const disclosureButtons = (name: RegExp) => screen.queryAllByRole("button", { name }).filter((b) => b.hasAttribute("aria-expanded"));
function getDisclosure(name: RegExp): HTMLElement {
  const found = disclosureButtons(name);
  if (found.length !== 1) throw new Error(`Expected exactly one disclosure matching ${String(name)}, found ${found.length}`);
  return found[0]!;
}
const findDisclosure = (name: RegExp) => waitFor(() => getDisclosure(name));


function renderWithQueryClient(ui: React.ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

const now = new Date().toISOString();

/** A recommendation that carries a concrete suggested value, so it can be edited (the default fixture suggests nothing). */
const EDITABLE_REC = { key: "rec-1", kind: "recommendation", summary: "Narrow the audience", suggestedValueJson: { preferredLessonMinutes: 10 } };

function briefFixture(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: "brief-1",
    courseId: "course-1",
    version: 1,
    revision: 1, // the concurrency token every review mutation must echo (expectedRevision)
    basisBriefVersionId: "intake-1",
    contentJson: {},
    aiAnalysisJson: [{ key: "rec-1", kind: "recommendation", summary: "Narrow the audience", suggestedValueJson: {} }],
    status: "in_review",
    confirmedAt: null,
    createdAt: now,
    recommendationDecisions: [
      { id: "dec-1", canonicalBriefVersionId: "brief-1", recommendationKey: "rec-1", action: "pending", editedValueJson: null, decidedAt: null, createdAt: now },
    ],
    clarificationQuestions: [
      { id: "q-1", canonicalBriefVersionId: "brief-1", question: "What is the target platform?", reasonContext: null, answerText: null, status: "pending", answeredAt: null, createdAt: now },
    ],
    ...overrides,
  };
}

function mockFetchSequence(responses: Array<{ match: (url: string, method: string) => boolean; body: unknown }>) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      const found = responses.find((r) => r.match(url, method));
      return {
        ok: true,
        status: 200,
        json: async () => found?.body ?? (url.includes("/canonical-brief/freshness") ? { freshness: freshnessFixture("FRESH") } : {}),
      } as Response;
    }),
  );
}

describe("CanonicalBriefPanel", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("keeps confirmation unavailable while a recommendation or question is PENDING", async () => {
    mockFetchSequence([
      { match: (url) => url.includes("/canonical-brief/current"), body: { canonicalBrief: briefFixture() } },
    ]);

    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);

    await waitFor(() => {
      expect(screen.getByText(/narrow the audience/i)).toBeInTheDocument();
    });

    const confirmButton = screen.getByRole("button", { name: /^confirm brief$/i });
    expect(confirmButton).toBeDisabled();
  });

  it("reflects a persisted Accept decision and unblocks confirmation once everything is resolved", async () => {
    // Question already answered, only the recommendation decision is pending -
    // so clicking Accept should be the one thing standing between here and confirm.
    const pendingBrief = briefFixture({
      clarificationQuestions: [
        { id: "q-1", canonicalBriefVersionId: "brief-1", question: "What is the target platform?", reasonContext: null, answerText: "Udemy", status: "answered", answeredAt: now, createdAt: now },
      ],
    });
    const acceptedBrief = briefFixture({
      recommendationDecisions: [
        { id: "dec-1", canonicalBriefVersionId: "brief-1", recommendationKey: "rec-1", action: "accepted", editedValueJson: null, decidedAt: now, createdAt: now },
      ],
      clarificationQuestions: pendingBrief.clarificationQuestions,
    });

    let decided = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method ?? "GET").toUpperCase();
        if (url.includes("/recommendations/dec-1") && method === "PATCH") {
          decided = true;
          return { ok: true, status: 200, json: async () => ({ decision: acceptedBrief.recommendationDecisions[0] }) } as Response;
        }
        if (url.includes("/canonical-brief/current") && method === "GET") {
          return { ok: true, status: 200, json: async () => ({ canonicalBrief: decided ? acceptedBrief : pendingBrief }) } as Response;
        }
        return { ok: true, status: 200, json: async () => ({}) } as Response;
      }),
    );

    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);

    await waitFor(() => expect(screen.getByRole("button", { name: /^confirm brief$/i })).toBeDisabled());

    fireEvent.click(screen.getByRole("button", { name: /^accept$/i }));

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /^confirm brief$/i })).not.toBeDisabled();
    });
  });
});


describe("CanonicalBriefPanel - job success -> canonical brief display (regression)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /**
   * Same class of bug as ResearchPanel's: a brief_analysis job reaching
   * SUCCEEDED must make the generated brief/recommendations actually show
   * up (via onSucceeded invalidating the current-brief query), and the
   * panel must never fall back to the "Start brief analysis" empty prompt
   * in the gap between success and that refetch landing - it should show a
   * finalizing state instead. Also asserts onSucceeded's invalidation fires
   * exactly once for this job, despite the job query's own polling re-renders.
   */
  it("refetches and displays the generated brief once brief_analysis succeeds, without reverting to the start prompt, invalidating exactly once", async () => {
    let jobPollCount = 0;
    let briefCallCount = 0;
    let resolveSecondBriefCall: ((value: Response) => void) | undefined;
    const secondBriefCallPromise = new Promise<Response>((resolve) => {
      resolveSecondBriefCall = resolve;
    });

    const generatedBrief = briefFixture({ status: "in_review" });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method ?? "GET").toUpperCase();

        if (url.includes("/canonical-brief/current") && method === "GET") {
          briefCallCount += 1;
          if (briefCallCount === 1) {
            return { ok: true, status: 200, json: async () => ({ canonicalBrief: null }) } as Response;
          }
          // Held open until the test resolves it, so we can observe the
          // gap between "job succeeded" and the refetch actually landing.
          return secondBriefCallPromise;
        }

        if (url.includes("/quotes") && method === "POST") {
          return {
            ok: true,
            status: 201,
            json: async () => ({
              quote: {
                id: "quote-1",
                workspaceId: "w1",
                courseId: "course-1",
                stage: "brief_analysis",
                estimatedCredits: 1,
                costDriversJson: {},
                expiresAt: new Date(Date.now() + 600_000).toISOString(),
                createdAt: now,
              },
            }),
          } as Response;
        }

        if (url.includes("/generation/courses/course-1/jobs") && method === "POST") {
          return {
            ok: true,
            status: 201,
            json: async () => ({
              job: {
                id: "job-1",
                courseId: "course-1",
                userId: "u1",
                stage: "brief_analysis",
                status: "queued",
                quoteId: "quote-1",
                idempotencyKey: "k1",
                attempt: 1,
                errorCode: null,
                errorMessage: null,
                startedAt: null,
                completedAt: null,
                createdAt: now,
              },
            }),
          } as Response;
        }

        if (url.includes("/generation/jobs/job-1")) {
          jobPollCount += 1;
          const status = jobPollCount < 2 ? "running" : "succeeded";
          return {
            ok: true,
            status: 200,
            json: async () => ({
              job: {
                id: "job-1",
                courseId: "course-1",
                userId: "u1",
                stage: "brief_analysis",
                status,
                quoteId: "quote-1",
                idempotencyKey: "k1",
                attempt: 1,
                errorCode: null,
                errorMessage: null,
                startedAt: now,
                completedAt: status === "succeeded" ? now : null,
                createdAt: now,
              },
            }),
          } as Response;
        }

        return { ok: true, status: 200, json: async () => ({}) } as Response;
      }),
    );

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidateSpy = vi.spyOn(client, "invalidateQueries");

    render(
      <QueryClientProvider client={client}>
        <CanonicalBriefPanel courseId="course-1" />
      </QueryClientProvider>,
    );

    await waitFor(() => expect(screen.getByRole("button", { name: /start brief analysis/i })).toBeInTheDocument());

    fireEvent.click(screen.getByRole("button", { name: /start brief analysis/i }));
    // UX-3C.5C/5D: starting the analysis only requests an estimate; the job is created by the explicit confirmation.
    fireEvent.click(await screen.findByRole("button", { name: /confirm and start/i }));

    await waitFor(() => expect(screen.getByText(/queued|running/i)).toBeInTheDocument());

    // Job has succeeded, but the invalidated current-brief refetch is still
    // held open - this must show the finalizing state, never let the
    // "Start brief analysis" prompt reappear as if nothing happened.
    await waitFor(
      () => expect(screen.getByText(/finalizing your canonical brief/i)).toBeInTheDocument(),
      { timeout: 4000 },
    );
    expect(screen.queryByRole("button", { name: /start brief analysis/i })).not.toBeInTheDocument();

    resolveSecondBriefCall?.({ ok: true, status: 200, json: async () => ({ canonicalBrief: generatedBrief }) } as Response);

    await waitFor(() => expect(screen.getByText(/narrow the audience/i)).toBeInTheDocument());
    expect(screen.queryByText(/finalizing your canonical brief/i)).not.toBeInTheDocument();

    const canonicalBriefInvalidations = invalidateSpy.mock.calls.filter((call) => {
      const arg = call[0] as { queryKey?: unknown[] } | undefined;
      return Array.isArray(arg?.queryKey) && arg.queryKey[0] === "canonical-brief";
    });
    expect(canonicalBriefInvalidations).toHaveLength(1);
  });
});

describe("CanonicalBriefPanel - confirmed brief structured summary", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("renders a confirmed brief's contentJson as readable labeled sections, not a raw JSON dump", async () => {
    const approvedBrief = briefFixture({
      status: "approved",
      version: 2,
      confirmedAt: now,
      recommendationDecisions: [],
      clarificationQuestions: [],
      contentJson: {
        basics: {
          title: "Intro to Machine Learning",
          description: "A beginner-friendly tour of ML fundamentals.",
          language: "English",
          estimatedLengthHours: 6,
          destinationPlatform: "udemy",
          format: "video",
        },
        audienceAndGoals: {
          targetAudience: "Early-career software engineers",
          audienceExpertiseLevel: "beginner",
          learningOutcomes: ["Explain supervised vs. unsupervised learning", "Train a simple classifier"],
          commercialGoal: "Lead generation for a bootcamp",
        },
        styleAndConstraints: {
          teachingStyle: "Hands-on, project-based",
          knownCompetitors: ["Coursera ML course"],
        },
        researchAndSources: {
          includeMarketResearch: true,
          sourceLinks: ["https://example.com/ml-market-report"],
        },
      },
    });

    mockFetchSequence([
      { match: (url) => url.includes("/canonical-brief/current"), body: { canonicalBrief: approvedBrief } },
    ]);

    const { container } = renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);

    await waitFor(() => {
      expect(screen.queryByText(/^Version \d+$/)).not.toBeInTheDocument(); // R5.FIX5.B: with the history unreadable no number is shown (the persisted one is never substituted)
      expect(screen.getByText("Confirmed")).toBeInTheDocument();
    });

    // Cards are collapsed by default; expanding replaces the short summary with the full content.
    fireEvent.click(getDisclosure(/^Audience/));

    // Readable labels and humanized values, not raw JSON property names/enum values.
    // Editorial redesign: the course title is the hero heading under a "Course topic" eyebrow; the expertise level is a hero fact; the remaining basics (destination platform) live in
    // the collapsed "Additional course details" disclosure, opened here the way a user does.
    expect(screen.getByText(/Course topic/)).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 2, name: "Intro to Machine Learning" })).toBeInTheDocument();
    expect(screen.getByText("Audience expertise level")).toBeInTheDocument();
    expect(screen.getByText("Beginner")).toBeInTheDocument();
    fireEvent.click(getDisclosure(/^Additional course details/));
    expect(screen.getByText("Destination platform")).toBeInTheDocument();
    expect(screen.getByText("Udemy")).toBeInTheDocument();
    // The audience is now the expanded "Audience" card (a labelled region), not a "Target audience" label/value row.
    // The section index (side nav and mobile tabs) also has "Audience" buttons; the disclosure is the one carrying aria-expanded.
    expect(getDisclosure(/^Audience$/)).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("heading", { level: 3, name: "Audience" })).toBeInTheDocument();
    expect(within(screen.getByRole("region", { name: "Audience" })).getByText("Early-career software engineers")).toBeVisible();

    // Arrays render as list items, not a JSON array.
    expect(screen.getByText("Explain supervised vs. unsupervised learning")).toBeInTheDocument();
    expect(screen.getByText("Train a simple classifier")).toBeInTheDocument();
    expect(screen.getByText("Coursera ML course")).toBeInTheDocument();

    // The raw-JSON dump must no longer be the primary presentation.
    expect(container.querySelector("pre")).not.toBeInTheDocument();
    expect(screen.queryByText(/"title":/)).not.toBeInTheDocument();
  });

  it("renders clarification answers as readable question/answer pairs", async () => {
    const approvedBrief = briefFixture({
      status: "approved",
      version: 1,
      confirmedAt: now,
      recommendationDecisions: [],
      clarificationQuestions: [],
      contentJson: {
        clarificationAnswers: [
          { question: "What is the target platform?", answer: "Udemy, with a Teachable backup." },
          { question: "Any prohibited topics?", answer: null },
        ],
      },
    });

    mockFetchSequence([
      { match: (url) => url.includes("/canonical-brief/current"), body: { canonicalBrief: approvedBrief } },
    ]);

    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);

    await waitFor(() => {
      expect(screen.queryByText(/^Version \d+$/)).not.toBeInTheDocument(); // R5.FIX5.B: with the history unreadable no number is shown (the persisted one is never substituted)
      expect(screen.getByText("Confirmed")).toBeInTheDocument();
    });

    expect(screen.getByText("What is the target platform?")).toBeInTheDocument();
    expect(screen.getByText("Udemy, with a Teachable backup.")).toBeInTheDocument();
    expect(screen.getByText("Any prohibited topics?")).toBeInTheDocument();
    expect(screen.getByText(/no answer given/i)).toBeInTheDocument();
  });

  it("renders incorporated research claims as a readable list and falls back gracefully for unanticipated fields", async () => {
    const approvedBrief = briefFixture({
      status: "approved",
      version: 3,
      confirmedAt: now,
      recommendationDecisions: [],
      clarificationQuestions: [],
      contentJson: {
        adoptedResearchClaims: [
          "73% of learners on this platform prefer project-based courses.",
          "Average course completion time is 4-6 hours for this topic.",
        ],
        // Not one of the known top-level keys - must still render, under a
        // graceful fallback, rather than being silently dropped.
        futureRoadmapNotes: { phase2: "Add an advanced track" },
      },
    });

    mockFetchSequence([
      { match: (url) => url.includes("/canonical-brief/current"), body: { canonicalBrief: approvedBrief } },
    ]);

    const { container } = renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);

    await waitFor(() => {
      expect(screen.queryByText(/^Version \d+$/)).not.toBeInTheDocument(); // R5.FIX5.B: with the history unreadable no number is shown (the persisted one is never substituted)
      expect(screen.getByText("Confirmed")).toBeInTheDocument();
    });

    expect(screen.getByText(/73% of learners on this platform prefer project-based courses\./)).toBeInTheDocument();
    expect(screen.getByText(/average course completion time is 4-6 hours/i)).toBeInTheDocument();

    // Unanticipated field still shows up somewhere readable, not hidden and not raw JSON.
    expect(screen.getByText("Additional course details")).toBeInTheDocument();
    expect(screen.getByText("Future roadmap notes")).toBeInTheDocument();
    expect(container.querySelector("pre")).not.toBeInTheDocument();
  });
});


function briefWithContent(contentJson: unknown, overrides: Partial<Record<string, unknown>> = {}) {
  return briefFixture({ contentJson, ...overrides });
}

function mockBrief(brief: unknown, extra?: (url: string, method: string, init?: RequestInit) => Response | Promise<Response> | undefined) {
  const calls: Array<{ url: string; method: string; body: string | undefined }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      calls.push({ url, method, body: typeof init?.body === "string" ? init.body : undefined });
      const custom = extra?.(url, method, init);
      if (custom) return custom;
      if (url.includes("/canonical-brief/current")) {
        return { ok: true, status: 200, json: async () => ({ canonicalBrief: brief }) } as Response;
      }
      if (url.includes("/canonical-brief/freshness")) return { ok: true, status: 200, json: async () => ({ freshness: freshnessFixture("FRESH") }) } as Response;
      return { ok: true, status: 200, json: async () => ({}) } as Response;
    }),
  );
  return calls;
}

const FULL_CONTENT = {
  basics: {
    title: "Intro to Machine Learning",
    description: "A beginner-friendly tour of ML fundamentals.",
    language: "en",
    estimatedLengthHours: 6,
    destinationPlatform: "udemy",
    format: "video",
  },
  audienceAndGoals: {
    targetAudience: "Early-career software engineers",
    audienceExpertiseLevel: "beginner",
    learningOutcomes: ["Explain supervised learning", "Train a simple classifier"],
    commercialGoal: "Lead generation",
  },
  styleAndConstraints: { teachingStyle: "Hands-on", knownCompetitors: ["Coursera ML course"] },
  researchAndSources: { includeMarketResearch: true, sourceLinks: ["https://example.com/report"] },
};

describe("CanonicalBriefPanel - Course Canvas presentation", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("shows the empty prompt when no brief exists and the loading skeleton before data arrives", async () => {
    mockBrief(null);
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    expect(screen.queryByRole("button", { name: /start brief analysis/i })).not.toBeInTheDocument();
    expect(await screen.findByRole("button", { name: /start brief analysis/i })).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 2, name: "Start your course brief" })).toBeInTheDocument();
  });

  it("shows a load error when the current brief cannot be fetched", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw new Error("network down");
    }));
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    expect(await screen.findByText(/could not load the canonical brief/i)).toBeInTheDocument();
  });

  it("renders the hero from the stored canonical content with humanized language, length and level", async () => {
    mockBrief(briefWithContent(FULL_CONTENT, { version: 4 }));
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    expect(await screen.findByRole("heading", { level: 2, name: "Intro to Machine Learning" })).toBeInTheDocument();
    expect(screen.getByText("A beginner-friendly tour of ML fundamentals.")).toBeInTheDocument();
    expect(screen.getByText("6 hours")).toBeInTheDocument();
    expect(screen.getByText("English")).toBeInTheDocument();
    expect(screen.getByText("Beginner")).toBeInTheDocument();
    expect(screen.queryByText(/^Version \d+$/)).not.toBeInTheDocument(); // R5.FIX5.B: with the history unreadable no number is shown (the persisted one is never substituted)
    expect(screen.getByText("In review")).toBeInTheDocument();
  });

  it("shows Not specified for absent hero values instead of inventing content", async () => {
    mockBrief(briefWithContent({}));
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    await screen.findByRole("heading", { level: 2, name: "Not specified" });
    expect(screen.getAllByText("Not specified")).toHaveLength(4);
    expect(screen.queryByRole("heading", { name: /course blueprint/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /additional course details/i })).not.toBeInTheDocument();
  });

  it("keeps unexpected or malformed values readable under additional details instead of dropping them", async () => {
    mockBrief(
      briefWithContent({
        basics: { title: 42, language: ["en"], brandNewField: "kept" },
        audienceAndGoals: "oops-not-an-object",
        mysterySection: { nested: { deep: ["a", "b"] } },
      }),
    );
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    await screen.findByRole("heading", { level: 2, name: "Not specified" });
    expect(screen.getByText("42")).toBeInTheDocument();
    expect(screen.getByText("kept")).toBeInTheDocument();
    expect(screen.getByText("oops-not-an-object")).toBeInTheDocument();
    expect(screen.getByText("Mystery section")).toBeInTheDocument();
    expect(screen.getByText("Deep")).toBeInTheDocument();
    expect(screen.getByText("a")).toBeInTheDocument();
  });

  it("renders blueprint cards collapsed with truthful summaries, and several can be open at once", async () => {
    mockBrief(briefWithContent(FULL_CONTENT));
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    await screen.findByRole("heading", { level: 2, name: "Course blueprint" });

    const audience = getDisclosure(/^Audience/);
    const outcomes = getDisclosure(/^Learning outcomes/);
    expect(audience).toHaveAttribute("aria-expanded", "false");
    expect(outcomes).toHaveAttribute("aria-expanded", "false");
    expect(outcomes).toHaveTextContent("2 outcomes");

    fireEvent.click(audience);
    fireEvent.click(outcomes);
    expect(audience).toHaveAttribute("aria-expanded", "true");
    expect(outcomes).toHaveAttribute("aria-expanded", "true");
    expect(document.getElementById(outcomes.getAttribute("aria-controls") ?? "")).not.toHaveAttribute("hidden");

    // The page also has the section-index <ol>s. With no version history loaded the outcomes are shown by the blueprint's own "Learning outcomes" disclosure: its region (named by
    // the disclosure button) contains the ordered list, in the stored order.
    const region = screen.getByRole("region", { name: "Learning outcomes" });
    expect(region).toBeVisible();
    expect(within(region).getAllByRole("listitem").map((li) => li.textContent)).toEqual([
      "Explain supervised learning",
      "Train a simple classifier",
    ]);

    fireEvent.click(audience);
    expect(audience).toHaveAttribute("aria-expanded", "false");
    expect(outcomes).toHaveAttribute("aria-expanded", "true");
  });

  it("truncates long collapsed summaries but keeps the full value readable once expanded", async () => {
    const longAudience = `Engineers ${"who ship production systems ".repeat(10)}`.trim();
    mockBrief(briefWithContent({ audienceAndGoals: { targetAudience: longAudience } }));
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    const button = await findDisclosure(/^Audience/);
    expect(button.textContent).toContain("…");
    expect(screen.getByText(longAudience)).not.toBeVisible();
    fireEvent.click(button);
    expect(screen.getByText(longAudience)).toBeVisible();
  });

  it("renders source links as safe external links and humanizes booleans in the research card", async () => {
    mockBrief(briefWithContent(FULL_CONTENT));
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    fireEvent.click(await findDisclosure(/^Research preferences/));
    const link = screen.getByRole("link", { name: "https://example.com/report" });
    expect(link).toHaveAttribute("href", "https://example.com/report");
    expect(link).toHaveAttribute("rel", expect.stringContaining("noopener"));
    expect(screen.getByText("Yes")).toBeInTheDocument();
  });

  it("puts platform, format and commercial goal under additional details, once", async () => {
    mockBrief(briefWithContent(FULL_CONTENT));
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    const toggle = await findDisclosure(/^Additional course details/);
    fireEvent.click(toggle);
    expect(screen.getAllByText("Udemy")).toHaveLength(1);
    expect(screen.getAllByText("Destination platform")).toHaveLength(1);
    expect(screen.getAllByText("Format")).toHaveLength(1);
    expect(screen.getAllByText("Commercial goal")).toHaveLength(1);
    expect(screen.getAllByText("Intro to Machine Learning")).toHaveLength(1);
  });

  it("shows accepted recommendations and clarification answers from the stored content", async () => {
    mockBrief(
      briefWithContent({
        adoptedRecommendations: { narrow_audience: { targetAudience: "Juniors" } },
        clarificationAnswers: [{ question: "Which platform?", answer: "Udemy" }],
      }),
    );
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    fireEvent.click(await findDisclosure(/^Additional course details/));
    expect(screen.getByText("Accepted recommendations")).toBeInTheDocument();
    expect(screen.getByText("Narrow audience")).toBeInTheDocument();
    expect(screen.getByText("Juniors")).toBeInTheDocument();
    expect(screen.getByText("Which platform?")).toBeInTheDocument();
  });

  it("derives the unresolved count and progress from decisions and questions", async () => {
    mockBrief(briefFixture());
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    expect(await screen.findByText("2 of 2 review items need your attention.")).toBeInTheDocument();
    expect(screen.getByText("0 of 2 resolved · 2 remaining")).toBeInTheDocument();
    expect(screen.getByRole("progressbar", { name: /review items resolved/i })).toHaveAttribute("aria-valuenow", "0");
    expect(screen.getByText("Recommendation")).toBeInTheDocument();
    expect(getDisclosure(/^Recommendations/)).toHaveAttribute("aria-expanded", "true");
    expect(getDisclosure(/^Clarification questions/)).toHaveAttribute("aria-expanded", "true");
  });

  it("labels recommendation kinds readably and does not use raw enum text", async () => {
    mockBrief(
      briefFixture({
        aiAnalysisJson: [
          { key: "a", kind: "missing_information", summary: "Add a goal" },
          { key: "b", kind: "inconsistency", summary: "Duration conflicts" },
        ],
        recommendationDecisions: [
          { id: "d1", canonicalBriefVersionId: "brief-1", recommendationKey: "a", action: "accepted", editedValueJson: null, decidedAt: now, createdAt: now },
          { id: "d2", canonicalBriefVersionId: "brief-1", recommendationKey: "b", action: "pending", editedValueJson: null, decidedAt: null, createdAt: now },
        ],
        clarificationQuestions: [],
      }),
    );
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    expect(await screen.findByText("Missing information")).toBeInTheDocument();
    expect(screen.getByText("Inconsistency")).toBeInTheDocument();
    expect(screen.getByText("Accepted")).toBeInTheDocument();
    expect(screen.getByText("Needs decision")).toBeInTheDocument();
    expect(screen.queryByText(/missing_information/)).not.toBeInTheDocument();
    expect(screen.getByText("1 of 2 review items need your attention.")).toBeInTheDocument();
  });

  it("handles a zero-item review without dividing by zero and allows confirmation", async () => {
    mockBrief(briefFixture({ aiAnalysisJson: [], recommendationDecisions: [], clarificationQuestions: [] }));
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    expect(await screen.findByText(/no recommendations or questions/i)).toBeInTheDocument();
    expect(screen.getByRole("progressbar", { name: /review items resolved/i })).toHaveAttribute("aria-valuenow", "100");
    expect(screen.getByText("0 of 0 resolved · 0 remaining")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^confirm brief$/i })).not.toBeDisabled();
    expect(disclosureButtons(/^Recommendations/)).toHaveLength(0);
  });

  it("keeps an unsaved answer draft when the questions disclosure is collapsed and reopened", async () => {
    mockBrief(briefFixture());
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    const toggle = await findDisclosure(/^Clarification questions/);
    const field = screen.getByLabelText(/your answer to: what is the target platform/i) as HTMLTextAreaElement;
    fireEvent.change(field, { target: { value: "Udemy first" } });

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(document.getElementById(toggle.getAttribute("aria-controls") ?? "")).toHaveAttribute("hidden");
    expect(field.isConnected).toBe(true);

    fireEvent.click(toggle);
    expect((screen.getByLabelText(/your answer to: what is the target platform/i) as HTMLTextAreaElement).value).toBe("Udemy first");
  });

  it("keeps an unsaved recommendation edit draft across a collapse", async () => {
    mockBrief(briefFixture({ aiAnalysisJson: [EDITABLE_REC] }));
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    const toggle = await findDisclosure(/^Recommendations/);
    fireEvent.click(screen.getByRole("button", { name: /^edit$/i }));
    fireEvent.change(screen.getByLabelText("Preferred lesson minutes"), { target: { value: "12" } });
    fireEvent.click(toggle);
    fireEvent.click(toggle);
    expect((screen.getByLabelText("Preferred lesson minutes") as HTMLInputElement).value).toBe("12");
  });

  it("sends the existing Skip, Submit and Edit mutations unchanged", async () => {
    const calls = mockBrief(briefFixture({ aiAnalysisJson: [EDITABLE_REC] }));
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    await screen.findByRole("button", { name: /^Skip$/ });

    fireEvent.click(screen.getByRole("button", { name: /^Skip$/ }));
    await waitFor(() => expect(calls.some((c) => c.method === "PATCH" && c.url.includes("/questions/q-1"))).toBe(true));
    expect(JSON.parse(calls.find((c) => c.url.includes("/questions/q-1"))?.body ?? "{}")).toEqual({ status: "skipped", expectedRevision: 1 });

    fireEvent.click(screen.getByRole("button", { name: /^edit$/i }));
    fireEvent.change(screen.getByLabelText("Preferred lesson minutes"), { target: { value: "12" } });
    fireEvent.click(screen.getByRole("button", { name: /save changes/i }));
    await waitFor(() => expect(calls.some((c) => c.method === "PATCH" && c.url.includes("/recommendations/dec-1"))).toBe(true));
    const edit = JSON.parse(calls.find((c) => c.url.includes("/recommendations/dec-1"))?.body ?? "{}") as { action?: string; editedValueJson?: unknown };
    expect(edit.action).toBe("edited");
    expect(edit.editedValueJson).toEqual({ preferredLessonMinutes: 12 });
  });

  it("offers Dismiss (the existing Ignore action) as a low-emphasis, non-destructive action", async () => {
    mockBrief(briefFixture());
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    const dismiss = await screen.findByRole("button", { name: /^dismiss$/i });
    expect(dismiss.className).not.toMatch(/danger|destructive/);
  });

  it("keeps a FRESH approved brief read-only: no review, confirm or re-run controls (the conditional recovery is covered in CanonicalBriefPanel.freshness.test.tsx)", async () => {
    mockBrief(
      briefWithContent(FULL_CONTENT, {
        status: "approved",
        version: 2,
        confirmedAt: now,
        recommendationDecisions: [],
        clarificationQuestions: [],
      }),
    );
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    expect(await screen.findByText("Confirmed")).toBeInTheDocument();
    expect(screen.queryByText(/^Version \d+$/)).not.toBeInTheDocument(); // R5.FIX5.B: with the history unreadable no number is shown (the persisted one is never substituted)
    expect(screen.queryByRole("heading", { name: "AI review" })).not.toBeInTheDocument();
    expect(screen.queryByRole("group", { name: /filter review items/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^confirm brief$/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /re-run analysis/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^accept$/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
  });

  it("adds no new editing, regeneration or navigation controls", async () => {
    mockBrief(briefWithContent(FULL_CONTENT));
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    await screen.findByRole("heading", { level: 2, name: "Intro to Machine Learning" });
    expect(screen.queryByRole("button", { name: /continue to research/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /undo|accept all|dismiss all|ignore all|regenerate/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /continue to research/i })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /re-run analysis/i })).toBeInTheDocument();
  });

  it("shows the existing job status while a re-run is in flight and keeps the current brief visible", async () => {
    // Paid re-run is two explicit steps: the estimate (a quote - nothing reserved) is returned immediately, the user confirms, and only then is the job request sent. That job request is
    // held open so the "starting" state is observable deterministically, then released so the queued job state can be observed.
    let releaseJob: (() => void) | undefined;
    const jobGate = new Promise<void>((resolve) => {
      releaseJob = resolve;
    });
    let jobPosts = 0;
    const queuedJob = {
      id: "job-9",
      courseId: "course-1",
      userId: "u1",
      stage: "brief_analysis",
      status: "queued",
      quoteId: "q1",
      idempotencyKey: "k",
      attempt: 1,
      errorCode: null,
      errorMessage: null,
      startedAt: null,
      completedAt: null,
      createdAt: now,
    };
    mockBrief(briefWithContent(FULL_CONTENT), (url, method) => {
      if (url.includes("/quotes") && method === "POST") {
        return {
          ok: true,
          status: 201,
          json: async () => ({ quote: { id: "q1", workspaceId: "w1", courseId: "course-1", stage: "brief_analysis", estimatedCredits: 1, costDriversJson: {}, expiresAt: new Date(Date.now() + 600_000).toISOString(), createdAt: now } }),
        } as Response;
      }
      if (url.includes("/generation/courses/course-1/jobs") && method === "POST") {
        jobPosts += 1;
        return jobGate.then(() => ({ ok: true, status: 201, json: async () => ({ job: queuedJob }) }) as Response);
      }
      if (url.includes("/generation/jobs/job-9")) {
        return { ok: true, status: 200, json: async () => ({ job: queuedJob }) } as Response;
      }
      return undefined;
    });
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    fireEvent.click(await screen.findByRole("button", { name: /re-run analysis/i }));
    // No job request exists before the explicit confirmation.
    const confirm = await screen.findByRole("button", { name: /confirm and start/i });
    expect(jobPosts).toBe(0);
    fireEvent.click(confirm);

    // Starting: the job request is still pending, no job exists yet, and the existing brief stays visible.
    // While the acceptance request is in flight the confirmation panel stays and its only action reads "Starting…" (disabled): a second confirmation cannot be sent.
    await waitFor(() => expect(screen.getByRole("button", { name: /^starting/i })).toBeDisabled());
    expect(jobPosts).toBe(1);
    expect(screen.getByRole("heading", { level: 2, name: "Intro to Machine Learning" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /re-run analysis/i })).toBeDisabled();

    // Queued: the job exists and is polled; the brief is still visible.
    releaseJob?.();
    await waitFor(() => expect(screen.getByText(/preparing brief analysis generation/i)).toBeInTheDocument());
    expect(jobPosts).toBe(1); // exactly one logical acceptance
    expect(screen.getByRole("heading", { level: 2, name: "Intro to Machine Learning" })).toBeInTheDocument();
  });
});


function decisionFor(key: string, action: "pending" | "accepted" | "edited" | "ignored") {
  return {
    id: `dec-${key}`,
    canonicalBriefVersionId: "brief-1",
    recommendationKey: key,
    action,
    editedValueJson: null,
    decidedAt: action === "pending" ? null : now,
    createdAt: now,
  };
}

function questionFor(id: string, status: "pending" | "answered" | "skipped", answerText: string | null = null) {
  return {
    id,
    canonicalBriefVersionId: "brief-1",
    question: `Question ${id}`,
    reasonContext: null,
    answerText,
    status,
    answeredAt: status === "pending" ? null : now,
    createdAt: now,
  };
}

/** Two recommendations (one accepted, one pending) and two questions (one pending, one answered). */
function mixedBrief(overrides: Partial<Record<string, unknown>> = {}) {
  return briefFixture({
    aiAnalysisJson: [
      { key: "ra", kind: "recommendation", summary: "Resolved rec text" },
      { key: "rb", kind: "inconsistency", summary: "Pending rec text", suggestedValueJson: { preferredLessonMinutes: 10 } },
    ],
    recommendationDecisions: [decisionFor("ra", "accepted"), decisionFor("rb", "pending")],
    clarificationQuestions: [questionFor("q-open", "pending"), questionFor("q-done", "answered", "Saved answer text")],
    ...overrides,
  });
}

describe("CanonicalBriefPanel - decision experience (UX-3C.4-C)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("derives filter counts from the authoritative decision and question states", async () => {
    mockBrief(mixedBrief());
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    const group = await screen.findByRole("group", { name: /filter review items/i });
    const buttons = within(group).getAllByRole("button");
    expect(buttons.map((b) => b.textContent)).toEqual(["All4", "Pending2", "Resolved2"]);
    expect(within(group).getByRole("button", { name: /^All/ })).toHaveAttribute("aria-pressed", "true");
    expect(within(group).getByRole("button", { name: /^Pending/ })).toHaveAttribute("aria-pressed", "false");
  });

  it("filters rows by resolved state without discarding any item", async () => {
    mockBrief(mixedBrief());
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    await screen.findByText("Pending rec text");
    expect(screen.getByText("Resolved rec text")).toBeVisible();
    expect(screen.getByText("Question q-done")).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: /^Pending/ }));
    expect(screen.getByRole("button", { name: /^Pending/ })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText("Pending rec text")).toBeVisible();
    expect(screen.getByText("Question q-open")).toBeVisible();
    expect(screen.getByText("Resolved rec text")).not.toBeVisible();
    expect(screen.getByText("Question q-done")).not.toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: /^Resolved/ }));
    expect(screen.getByText("Resolved rec text")).toBeVisible();
    expect(screen.getByText("Saved answer text")).toBeVisible();
    expect(screen.getByText("Pending rec text")).not.toBeVisible();
    expect(screen.getByText("Question q-open")).not.toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: /^All/ }));
    expect(screen.getByText("Pending rec text")).toBeVisible();
    expect(screen.getByText("Resolved rec text")).toBeVisible();
  });

  it("shows an empty state for a filter with no matching items", async () => {
    mockBrief(briefFixture());
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    fireEvent.click(await screen.findByRole("button", { name: /^Resolved/ }));
    expect(screen.getAllByText("Nothing has been resolved here yet.")).toHaveLength(2);
  });

  it("shows the pending empty state once everything is resolved", async () => {
    mockBrief(
      briefFixture({
        recommendationDecisions: [decisionFor("rec-1", "ignored")],
        clarificationQuestions: [questionFor("q-1", "skipped")],
      }),
    );
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    fireEvent.click(await screen.findByRole("button", { name: /^Pending/ }));
    expect(screen.getAllByText("Nothing is waiting for a decision here.")).toHaveLength(2);
    expect(screen.getByText("All 2 review items are resolved.")).toBeInTheDocument();
  });

  it("renders mixed recommendation and question states with readable labels", async () => {
    mockBrief(mixedBrief({ clarificationQuestions: [questionFor("q-open", "pending"), questionFor("q-done", "answered", "Saved answer text"), questionFor("q-skip", "skipped")] }));
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    await screen.findByText("Pending rec text");
    expect(screen.getByText("Accepted")).toBeInTheDocument();
    expect(screen.getByText("Needs decision")).toBeInTheDocument();
    expect(screen.getByText("Needs answer")).toBeInTheDocument();
    expect(screen.getByText("Answered")).toBeInTheDocument();
    expect(screen.getByText("Skipped")).toBeInTheDocument();
    expect(screen.getByText("Saved answer text")).toBeInTheDocument();
  });

  it("keeps a single, accurate progress indicator", async () => {
    mockBrief(mixedBrief());
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    await screen.findByText("Pending rec text");
    expect(screen.getAllByRole("progressbar")).toHaveLength(1);
    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "50");
    expect(screen.getByText("2 of 4 resolved · 2 remaining")).toBeInTheDocument();
  });

  it("preserves an unsaved answer across filter changes", async () => {
    mockBrief(mixedBrief());
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    const field = (await screen.findByLabelText(/your answer to: question q-open/i)) as HTMLTextAreaElement;
    fireEvent.change(field, { target: { value: "half-written answer" } });
    fireEvent.click(screen.getByRole("button", { name: /^Resolved/ }));
    expect(field.isConnected).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: /^All/ }));
    expect((screen.getByLabelText(/your answer to: question q-open/i) as HTMLTextAreaElement).value).toBe("half-written answer");
  });

  it("preserves an open recommendation editor and its draft across filter changes", async () => {
    mockBrief(mixedBrief());
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    await screen.findByText("Pending rec text");
    const pendingRow = screen.getByText("Pending rec text").closest("li") as HTMLElement;
    fireEvent.click(within(pendingRow).getByRole("button", { name: /^edit$/i }));
    fireEvent.change(within(pendingRow).getByLabelText("Preferred lesson minutes"), { target: { value: "15" } });
    fireEvent.click(screen.getByRole("button", { name: /^Resolved/ }));
    fireEvent.click(screen.getByRole("button", { name: /^All/ }));
    expect((within(pendingRow).getByLabelText("Preferred lesson minutes") as HTMLInputElement).value).toBe("15");
  });

  it("sends the unchanged Accept, Dismiss and Submit payloads", async () => {
    const calls = mockBrief(mixedBrief());
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    await screen.findByText("Pending rec text");
    const pendingRow = screen.getByText("Pending rec text").closest("li") as HTMLElement;

    fireEvent.click(within(pendingRow).getByRole("button", { name: /^accept$/i }));
    await waitFor(() => expect(calls.some((c) => c.url.includes("/recommendations/dec-rb"))).toBe(true));
    expect(JSON.parse(calls.find((c) => c.url.includes("/recommendations/dec-rb"))?.body ?? "{}")).toEqual({ action: "accepted", expectedRevision: 1 });

    await waitFor(() => expect(within(pendingRow).getByRole("button", { name: /^dismiss$/i })).not.toBeDisabled());
    fireEvent.click(within(pendingRow).getByRole("button", { name: /^dismiss$/i }));
    await waitFor(() => expect(calls.filter((c) => c.url.includes("/recommendations/dec-rb"))).toHaveLength(2));
    expect(JSON.parse(calls.filter((c) => c.url.includes("/recommendations/dec-rb"))[1]?.body ?? "{}")).toEqual({ action: "ignored", expectedRevision: 1 });

    fireEvent.change(screen.getByLabelText(/your answer to: question q-open/i), { target: { value: "  Udemy  " } });
    fireEvent.click(screen.getByRole("button", { name: /submit answer/i }));
    await waitFor(() => expect(calls.some((c) => c.url.includes("/questions/q-open"))).toBe(true));
    expect(JSON.parse(calls.find((c) => c.url.includes("/questions/q-open"))?.body ?? "{}")).toEqual({ status: "answered", answerText: "Udemy", expectedRevision: 1 });
  });

  it("disables the decision controls while a decision request is pending", async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    mockBrief(mixedBrief(), (url, method) => {
      if (method === "PATCH" && url.includes("/recommendations/dec-rb")) {
        return gate.then(() => ({ ok: true, status: 200, json: async () => ({ decision: decisionFor("rb", "accepted") }) }) as Response);
      }
      return undefined;
    });
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    await screen.findByText("Pending rec text");
    const pendingRow = screen.getByText("Pending rec text").closest("li") as HTMLElement;
    fireEvent.click(within(pendingRow).getByRole("button", { name: /^accept$/i }));
    await waitFor(() => expect(within(pendingRow).getByRole("button", { name: /^dismiss$/i })).toBeDisabled());
    expect(within(pendingRow).getByRole("button", { name: /^edit$/i })).toBeDisabled();
    release?.();
    await waitFor(() => expect(within(pendingRow).getByRole("button", { name: /^dismiss$/i })).not.toBeDisabled());
  });

  it("re-enables the controls and keeps the item pending when a decision request fails", async () => {
    const calls = mockBrief(mixedBrief(), (url, method) => {
      if (method === "PATCH" && url.includes("/recommendations/dec-rb")) {
        return { ok: false, status: 500, json: async () => ({ error: { message: "boom" } }) } as Response;
      }
      return undefined;
    });
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    await screen.findByText("Pending rec text");
    const pendingRow = screen.getByText("Pending rec text").closest("li") as HTMLElement;
    fireEvent.click(within(pendingRow).getByRole("button", { name: /^accept$/i }));
    await waitFor(() => expect(calls.some((c) => c.method === "PATCH")).toBe(true));
    await waitFor(() => expect(within(pendingRow).getByRole("button", { name: /^accept$/i })).not.toBeDisabled());
    expect(within(pendingRow).getByText("Needs decision")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^confirm brief$/i })).toBeDisabled();
  });

  it("explains why confirmation is unavailable and enables it when everything is resolved", async () => {
    mockBrief(mixedBrief());
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    expect(await screen.findByText("2 items still need a decision before you can confirm.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^confirm brief$/i })).toBeDisabled();
  });

  it("enables confirmation with a clear message when nothing is pending", async () => {
    mockBrief(
      mixedBrief({
        recommendationDecisions: [decisionFor("ra", "accepted"), decisionFor("rb", "edited")],
        clarificationQuestions: [questionFor("q-open", "skipped"), questionFor("q-done", "answered", "Saved answer text")],
      }),
    );
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    expect(await screen.findByText("Everything is resolved. You can confirm this brief.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^confirm brief$/i })).not.toBeDisabled();
  });

  it("shows the version once, in the hero, while the re-run action stays available", async () => {
    // The number shown to the user is the SERVER's display number from the visible history (never the persisted `version`, and never invented when the history is missing), so the fixture
    // carries that history: this draft is the third visible version.
    const history = {
      currentConfirmedId: null,
      activeDraftId: "brief-1",
      latestId: "brief-1",
      versions: [{ id: "brief-1", version: 3, displayNumber: 3, canRemoveFromHistory: false, status: "in_review", role: "active_draft", revision: 1, basisBriefVersionId: "intake-1", createdAt: now, confirmedAt: null, discardedAt: null, seedSource: null, hasUnresolvedConflict: false }],
      truncated: false,
      nextBefore: null,
      nextDraftDisplayNumber: 4,
      historyToken: "tok-1",
      supplementalVersionIds: [],
      capabilities: { aiOutcomes: { available: false, reason: "GATED" } },
    };
    mockBrief(mixedBrief({ version: 3 }), (url) => (url.endsWith("/canonical-brief/versions") ? ({ ok: true, status: 200, json: async () => ({ history }) } as Response) : undefined));
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    await screen.findByText("Pending rec text");
    await waitFor(() => expect(screen.getAllByText(/version 3/i)).toHaveLength(1)); // once: the selector shows "Version" and the number in separate elements, so only the hero matches
    expect(screen.queryByText(/analysis version/i)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /re-run analysis/i })).toBeInTheDocument();
  });

  it("summarizes blueprint cards with their actual values", async () => {
    mockBrief(briefWithContent(FULL_CONTENT));
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    expect(await findDisclosure(/^Learning outcomes/)).toHaveTextContent("2 outcomes · Explain supervised learning");
    expect(getDisclosure(/^Teaching approach/)).toHaveTextContent("Teaching style: Hands-on · Known competitors (1)");
    expect(getDisclosure(/^Research preferences/)).toHaveTextContent("Market research included: Yes · Source links (1)");
  });

  it("keeps false and zero values and unknown nested content, and does not duplicate empty outcomes", async () => {
    mockBrief(
      briefWithContent({
        audienceAndGoals: { learningOutcomes: [] },
        styleAndConstraints: { flagOff: false, attempts: 0 },
        mysterySection: { nested: { deep: ["kept"] } },
      }),
    );
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    fireEvent.click(await findDisclosure(/^Teaching approach/));
    const teaching = within(screen.getByRole("region", { name: "Teaching approach" }));
    expect(teaching.getByText("Flag off")).toBeInTheDocument();
    expect(teaching.getByText("No")).toBeInTheDocument();
    expect(teaching.getByText("Attempts")).toBeInTheDocument();
    expect(teaching.getByText("0")).toBeInTheDocument();
    expect(screen.getByText("kept")).toBeInTheDocument();
    expect(screen.queryByText("Learning objectives")).not.toBeInTheDocument();
  });
});


const okJson = (body: unknown) => ({ ok: true, status: 200, json: async () => body }) as Response;
const failJson = () => ({ ok: false, status: 500, json: async () => ({ error: { message: "boom" } }) }) as Response;

function deferred() {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** Two pending recommendations, each with its own suggested value, and no questions. */
function twoEditableBrief(overrides: Partial<Record<string, unknown>> = {}) {
  return briefFixture({
    aiAnalysisJson: [
      { key: "ra", kind: "recommendation", summary: "First rec", suggestedValueJson: { lessonMinutes: 10 } },
      { key: "rb", kind: "recommendation", summary: "Second rec", suggestedValueJson: { audience: "Beginners" } },
    ],
    recommendationDecisions: [decisionFor("ra", "pending"), decisionFor("rb", "pending")],
    clarificationQuestions: [],
    ...overrides,
  });
}

const rowOf = (text: string) => screen.getByText(text).closest("li") as HTMLElement;

/**
 * Review groups with nothing left to decide start collapsed (their panel is `hidden`, so its controls are not in the accessibility tree).
 * These open a group the way a user does - by pressing its disclosure button - and wait until it reports itself expanded.
 */
async function openDisclosure(name: RegExp) {
  const toggle = await findDisclosure(name);
  if (toggle.getAttribute("aria-expanded") === "false") fireEvent.click(toggle);
  await waitFor(() => expect(toggle).toHaveAttribute("aria-expanded", "true"));
}
const openRecommendations = () => openDisclosure(/^Recommendations/);
const openQuestions = () => openDisclosure(/^Clarification questions/);

describe("CanonicalBriefPanel - recommendation editor and mutation reliability (UX-3C.4-D)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("explains a recommendation with no suggested value instead of offering an editor, and keeps Accept and Dismiss", async () => {
    mockBrief(briefFixture());
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    await screen.findByText("Narrow the audience");
    expect(screen.queryByRole("button", { name: /^edit$/i })).not.toBeInTheDocument();
    expect(screen.getByText(/no specific value to change/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^accept$/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^dismiss$/i })).toBeInTheDocument();
  });

  it("shows the suggested value in plain language and opens a typed editor, not JSON", async () => {
    mockBrief(briefFixture({ aiAnalysisJson: [EDITABLE_REC] }));
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    await screen.findByText("Narrow the audience");
    const row = rowOf("Narrow the audience");
    expect(within(row).getByText("Suggested value")).toBeInTheDocument();
    expect(within(row).getByText("Preferred lesson minutes")).toBeInTheDocument();
    expect(within(row).getByText("10")).toBeInTheDocument();

    fireEvent.click(within(row).getByRole("button", { name: /^edit$/i }));
    expect(within(row).getByLabelText("Preferred lesson minutes")).toHaveValue("10");
    // No raw JSON anywhere in the editor: no Advanced control, no JSON text box, no JSON wording. Nothing is changed yet, so Save is off.
    expect(within(row).queryByRole("button", { name: /advanced/i })).not.toBeInTheDocument();
    expect(within(row).queryByLabelText(/json/i)).not.toBeInTheDocument();
    expect(within(row).queryByText(/json/i)).not.toBeInTheDocument();
    expect(within(row).getAllByRole("textbox")).toHaveLength(1);
    expect(within(row).getByRole("button", { name: "Save changes" })).toBeDisabled();
  });

  it("sends the edited value, preserving unknown, false and zero properties, and never invents a field", async () => {
    const calls = mockBrief(
      briefFixture({
        aiAnalysisJson: [{ key: "rec-1", kind: "recommendation", summary: "Tune it", suggestedValueJson: { lessonMinutes: 10, flag: false, zero: 0, extra: { x: 1 }, nothing: null, mixed: ["a", 1], emptyText: "", emptyList: [] } }],
      }),
    );
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    fireEvent.click(await screen.findByRole("button", { name: /^edit$/i }));
    fireEvent.change(screen.getByLabelText("Lesson minutes"), { target: { value: "12" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(calls.some((c) => c.method === "PATCH" && c.url.includes("/recommendations/dec-1"))).toBe(true));
    expect(JSON.parse(calls.find((c) => c.url.includes("/recommendations/dec-1"))?.body ?? "{}")).toEqual({
      action: "edited",
      expectedRevision: 1,
      editedValueJson: { lessonMinutes: 12, flag: false, zero: 0, extra: { x: 1 }, nothing: null, mixed: ["a", 1], emptyText: "", emptyList: [] },
    });
  });

  it("keeps the editor open and shows Saving… until the save succeeds, then closes it", async () => {
    const gate = deferred();
    mockBrief(briefFixture({ aiAnalysisJson: [EDITABLE_REC] }), (url, method) =>
      method === "PATCH" && url.includes("/recommendations/dec-1") ? gate.promise.then(() => okJson({ decision: decisionFor("rec-1", "edited") })) : undefined,
    );
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    fireEvent.click(await screen.findByRole("button", { name: /^edit$/i }));
    fireEvent.change(screen.getByLabelText("Preferred lesson minutes"), { target: { value: "14" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));

    await waitFor(() => expect(screen.getByRole("button", { name: "Saving…" })).toBeDisabled());
    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
    expect(screen.getByLabelText("Preferred lesson minutes")).toHaveValue("14");
    // Clicking Save is not success: nothing is confirmed while the request is still in flight.
    expect(screen.queryByText("Changes saved")).not.toBeInTheDocument();

    gate.resolve();
    await waitFor(() => expect(screen.queryByRole("button", { name: "Save changes" })).not.toBeInTheDocument());
    expect(screen.getByRole("button", { name: /^accept$/i })).toBeInTheDocument();
    expect(await screen.findByText("Changes saved")).toBeInTheDocument();
  });

  it("keeps the draft and shows an inline error when saving fails, and a retry succeeds", async () => {
    let attempts = 0;
    const calls = mockBrief(briefFixture({ aiAnalysisJson: [EDITABLE_REC] }), (url, method) => {
      if (method === "PATCH" && url.includes("/recommendations/dec-1")) {
        attempts += 1;
        return attempts === 1 ? failJson() : okJson({ decision: decisionFor("rec-1", "edited") });
      }
      return undefined;
    });
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    fireEvent.click(await screen.findByRole("button", { name: /^edit$/i }));
    fireEvent.change(screen.getByLabelText("Preferred lesson minutes"), { target: { value: "16" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("We couldn't save this decision.");
    expect(screen.getByLabelText("Preferred lesson minutes")).toHaveValue("16");
    expect(screen.getByRole("button", { name: "Save changes" })).not.toBeDisabled();
    expect(screen.queryByText("Changes saved")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Save changes" })).not.toBeInTheDocument());
    expect(calls.filter((c) => c.method === "PATCH")).toHaveLength(2);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(await screen.findByText("Changes saved")).toBeInTheDocument();
  });

  it("cancels an edit without sending anything and starts fresh next time", async () => {
    const calls = mockBrief(briefFixture({ aiAnalysisJson: [EDITABLE_REC] }));
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    fireEvent.click(await screen.findByRole("button", { name: /^edit$/i }));
    fireEvent.change(screen.getByLabelText("Preferred lesson minutes"), { target: { value: "99" } });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(calls.filter((c) => c.method === "PATCH")).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: /^edit$/i }));
    expect(screen.getByLabelText("Preferred lesson minutes")).toHaveValue("10");
  });

  it("sends nothing and shows the field error for an invalid number", async () => {
    const calls = mockBrief(briefFixture({ aiAnalysisJson: [EDITABLE_REC] }));
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    fireEvent.click(await screen.findByRole("button", { name: /^edit$/i }));
    fireEvent.change(screen.getByLabelText("Preferred lesson minutes"), { target: { value: "ten" } });
    expect(screen.getByText("Enter a number, for example 10 or 7.5.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save changes" })).toBeDisabled();
    expect(calls.filter((c) => c.method === "PATCH")).toHaveLength(0);
  });

  it("refuses a second Save in the same tick, before React has re-rendered", async () => {
    const calls = mockBrief(briefFixture({ aiAnalysisJson: [EDITABLE_REC] }));
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    fireEvent.click(await screen.findByRole("button", { name: /^edit$/i }));
    fireEvent.change(screen.getByLabelText("Preferred lesson minutes"), { target: { value: "11" } });
    const save = screen.getByRole("button", { name: "Save changes" });
    act(() => {
      save.click();
      save.click();
    });
    await waitFor(() => expect(calls.some((c) => c.method === "PATCH")).toBe(true));
    expect(calls.filter((c) => c.method === "PATCH")).toHaveLength(1);
  });

  it("refuses a second Accept in the same tick", async () => {
    const calls = mockBrief(briefFixture());
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    const accept = await screen.findByRole("button", { name: /^accept$/i });
    act(() => {
      accept.click();
      accept.click();
    });
    await waitFor(() => expect(calls.some((c) => c.method === "PATCH")).toBe(true));
    expect(calls.filter((c) => c.method === "PATCH")).toHaveLength(1);
  });

  it("shows Saving… on the action that is in flight and marks only that row busy", async () => {
    const gate = deferred();
    mockBrief(twoEditableBrief(), (url, method) =>
      method === "PATCH" && url.includes("/recommendations/dec-ra") ? gate.promise.then(() => okJson({})) : undefined,
    );
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    await screen.findByText("First rec");
    fireEvent.click(within(rowOf("First rec")).getByRole("button", { name: /^accept$/i }));
    await waitFor(() => expect(within(rowOf("First rec")).getByRole("button", { name: "Saving…" })).toBeDisabled());
    expect(rowOf("First rec")).toHaveAttribute("aria-busy", "true");
    expect(rowOf("Second rec")).not.toHaveAttribute("aria-busy");
    expect(within(rowOf("Second rec")).getByRole("button", { name: /^accept$/i })).toBeDisabled();
    gate.resolve();
    await waitFor(() => expect(within(rowOf("Second rec")).getByRole("button", { name: /^accept$/i })).not.toBeDisabled());
  });

  it("does not let one editor's result close or change another open editor", async () => {
    const gate = deferred();
    mockBrief(twoEditableBrief(), (url, method) =>
      method === "PATCH" && url.includes("/recommendations/dec-ra") ? gate.promise.then(() => okJson({})) : undefined,
    );
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    await screen.findByText("First rec");
    fireEvent.click(within(rowOf("First rec")).getByRole("button", { name: /^edit$/i }));
    fireEvent.click(within(rowOf("Second rec")).getByRole("button", { name: /^edit$/i }));
    fireEvent.change(within(rowOf("Second rec")).getByLabelText("Audience"), { target: { value: "Advanced learners" } });
    fireEvent.change(within(rowOf("First rec")).getByLabelText("Lesson minutes"), { target: { value: "11" } });

    fireEvent.click(within(rowOf("First rec")).getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(within(rowOf("Second rec")).getByRole("button", { name: "Save changes" })).toBeDisabled());
    expect(within(rowOf("Second rec")).getByLabelText("Audience")).toHaveValue("Advanced learners");

    gate.resolve();
    await waitFor(() => expect(within(rowOf("First rec")).queryByRole("button", { name: "Save changes" })).not.toBeInTheDocument());
    expect(within(rowOf("Second rec")).getByLabelText("Audience")).toHaveValue("Advanced learners");
  });

  it("cancelling one editor leaves another open draft untouched", async () => {
    mockBrief(twoEditableBrief());
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    await screen.findByText("First rec");
    fireEvent.click(within(rowOf("First rec")).getByRole("button", { name: /^edit$/i }));
    fireEvent.click(within(rowOf("Second rec")).getByRole("button", { name: /^edit$/i }));
    fireEvent.change(within(rowOf("Second rec")).getByLabelText("Audience"), { target: { value: "Keep me" } });
    fireEvent.click(within(rowOf("First rec")).getByRole("button", { name: "Cancel" }));
    expect(within(rowOf("Second rec")).getByLabelText("Audience")).toHaveValue("Keep me");
  });

  it("shows a visible error and re-enables Dismiss and Accept when a decision fails", async () => {
    mockBrief(briefFixture(), (url, method) => (method === "PATCH" && url.includes("/recommendations/") ? failJson() : undefined));
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    fireEvent.click(await screen.findByRole("button", { name: /^dismiss$/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent("We couldn't save this decision.");
    expect(screen.getByRole("button", { name: /^dismiss$/i })).not.toBeDisabled();
    expect(screen.getByRole("button", { name: /^accept$/i })).not.toBeDisabled();
    expect(screen.getByText("Needs decision")).toBeInTheDocument();
  });

  it("keeps the typed answer and shows an error when Submit answer fails, and Skip errors are visible too", async () => {
    mockBrief(briefFixture(), (url, method) => (method === "PATCH" && url.includes("/questions/") ? failJson() : undefined));
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    const field = (await screen.findByLabelText(/your answer to: what is the target platform/i)) as HTMLTextAreaElement;
    fireEvent.change(field, { target: { value: "Udemy" } });
    fireEvent.click(screen.getByRole("button", { name: /submit answer/i }));
    expect(await screen.findByText(/we couldn't save your answer/i)).toBeInTheDocument();
    expect(field.value).toBe("Udemy");
    expect(screen.getByRole("button", { name: /submit answer/i })).not.toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: /^skip$/i }));
    await waitFor(() => expect(screen.getAllByText(/we couldn't save your answer/i).length).toBeGreaterThan(0));
    expect(field.value).toBe("Udemy");
  });

  it("blocks an answer over 5,000 characters with a clear message", async () => {
    const calls = mockBrief(briefFixture());
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    const field = await screen.findByLabelText(/your answer to: what is the target platform/i);
    fireEvent.change(field, { target: { value: "x".repeat(5001) } });
    expect(screen.getByText(/answers can be up to 5,000 characters/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /submit answer/i })).toBeDisabled();
    expect(calls.filter((c) => c.method === "PATCH")).toHaveLength(0);
  });

  it("does not allow confirmation while an answer request is still in flight, and allows it once the saved answer is shown", async () => {
    // R5.FIX3: the typed answer is only "saved" once the server holds it. The old mock never changed the stored question, so the typed text stayed an unsaved draft (which
    // intentionally blocks Confirm). The server stand-in now returns the answered question at the next revision after the PATCH, as the real backend does.
    const base = briefFixture({
      aiAnalysisJson: [{ key: "rec-1", kind: "recommendation", summary: "Done already" }],
      recommendationDecisions: [decisionFor("rec-1", "accepted")],
      clarificationQuestions: [questionFor("q-1", "skipped")],
    });
    const after = { ...base, revision: 2, clarificationQuestions: [questionFor("q-1", "answered", "Later answer")] };
    const { gate, handler } = gatedWrite(isAnswerPatch, () => after);
    const calls = mockBrief(base, handler);
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    await waitFor(() => expect(screen.getByRole("button", { name: /^confirm brief$/i })).not.toBeDisabled());
    await openQuestions();
    fireEvent.change(screen.getByLabelText(/your answer to: question q-1/i), { target: { value: "Later answer" } });
    // An unsaved typed answer blocks Confirm on its own (R5.FIX2 F3).
    await waitFor(() => expect(screen.getByRole("button", { name: /^confirm brief$/i })).toBeDisabled());
    fireEvent.click(screen.getByRole("button", { name: /submit answer/i }));
    await waitFor(() => expect(patchesOf(calls)).toHaveLength(1));
    expect(JSON.parse(patchesOf(calls)[0]!.body ?? "{}")).toEqual({ status: "answered", answerText: "Later answer", expectedRevision: 1 });
    expect(screen.getByRole("button", { name: /^confirm brief$/i })).toBeDisabled();
    gate.resolve();
    await waitFor(() => expect(screen.getByRole("button", { name: /^confirm brief$/i })).not.toBeDisabled());
    expect(screen.queryByText(/changed somewhere else/i)).not.toBeInTheDocument();
  });

  it("shows the saved edit, the accepted value and nothing for a dismissed recommendation", async () => {
    mockBrief(
      briefFixture({
        aiAnalysisJson: [
          { key: "ra", kind: "recommendation", summary: "Edited one", suggestedValueJson: { lessonMinutes: 10 } },
          { key: "rb", kind: "recommendation", summary: "Accepted one", suggestedValueJson: { audience: "Beginners" } },
          { key: "rc", kind: "recommendation", summary: "Dismissed one", suggestedValueJson: { format: "video" } },
        ],
        recommendationDecisions: [
          { ...decisionFor("ra", "edited"), editedValueJson: { lessonMinutes: 12 } },
          decisionFor("rb", "accepted"),
          decisionFor("rc", "ignored"),
        ],
        clarificationQuestions: [],
      }),
    );
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    await screen.findByText("Edited one");
    expect(within(rowOf("Edited one")).getByText("Your edited value")).toBeInTheDocument();
    expect(within(rowOf("Edited one")).getByText("12")).toBeInTheDocument();
    expect(within(rowOf("Edited one")).queryByText("10")).not.toBeInTheDocument();
    expect(within(rowOf("Accepted one")).getByText("Accepted value")).toBeInTheDocument();
    expect(within(rowOf("Accepted one")).getByText("Beginners")).toBeInTheDocument();
    expect(within(rowOf("Dismissed one")).getByText("Dismissed")).toBeInTheDocument();
    expect(within(rowOf("Dismissed one")).queryByText("video")).not.toBeInTheDocument();
  });

  it("starts re-editing from the saved edit and treats an unchanged copy as nothing to save", async () => {
    mockBrief(
      briefFixture({
        aiAnalysisJson: [{ key: "rec-1", kind: "recommendation", summary: "Edited one", suggestedValueJson: { lessonMinutes: 10 } }],
        recommendationDecisions: [{ ...decisionFor("rec-1", "edited"), id: "dec-1", editedValueJson: { lessonMinutes: 12 } }],
        clarificationQuestions: [],
      }),
    );
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    await openRecommendations();
    // An edited recommendation offers "Edit again" (never a bare Edit or a bare Accept).
    const row = rowOf("Edited one");
    expect(within(row).queryByRole("button", { name: /^edit$/i })).not.toBeInTheDocument();
    expect(within(row).queryByRole("button", { name: /^accept$/i })).not.toBeInTheDocument();
    fireEvent.click(await within(row).findByRole("button", { name: /^edit again$/i }));
    expect(screen.getByLabelText("Lesson minutes")).toHaveValue("12");
    expect(screen.getByRole("button", { name: "Save changes" })).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Lesson minutes"), { target: { value: "13" } });
    expect(screen.getByRole("button", { name: "Save changes" })).not.toBeDisabled();
  });

  it("tells the user a skipped question can still be answered", async () => {
    mockBrief(briefFixture({ clarificationQuestions: [questionFor("q-1", "skipped")] }));
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    expect(await screen.findByText("You skipped this question. You can still answer it.")).toBeInTheDocument();
    await openQuestions();
    expect(screen.getByRole("button", { name: /submit answer/i })).toBeInTheDocument();
  });

  it("makes no generation, quote or billing request when deciding, answering or editing", async () => {
    const calls = mockBrief(briefFixture({ aiAnalysisJson: [EDITABLE_REC] }));
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    fireEvent.click(await screen.findByRole("button", { name: /^edit$/i }));
    fireEvent.change(screen.getByLabelText("Preferred lesson minutes"), { target: { value: "11" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(calls.some((c) => c.method === "PATCH")).toBe(true));
    const unrelated = calls.filter((c) => /generation|quotes|billing|jobs/.test(c.url));
    expect(unrelated).toEqual([]);
  });

  it("keeps an approved brief read-only: no Edit, Accept, Dismiss or answer controls", async () => {
    mockBrief(
      briefWithContent(FULL_CONTENT, {
        status: "approved",
        version: 2,
        confirmedAt: now,
        aiAnalysisJson: [EDITABLE_REC],
        recommendationDecisions: [{ ...decisionFor("rec-1", "accepted"), id: "dec-1" }],
        clarificationQuestions: [questionFor("q-1", "answered", "Udemy")],
      }),
    );
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    await screen.findByText("Confirmed");
    for (const name of [/^edit$/i, /^accept$/i, /^dismiss$/i, /submit answer/i, /^skip$/i, /save changes/i]) {
      expect(screen.queryByRole("button", { name })).not.toBeInTheDocument();
    }
  });
});

/** An accepted recommendation and a skipped question: the brief is confirmable, and both a decision and an answer can still be saved. */
function eligibleBrief() {
  return briefFixture({
    aiAnalysisJson: [EDITABLE_REC],
    recommendationDecisions: [{ ...decisionFor("rec-1", "accepted"), id: "dec-1" }],
    clarificationQuestions: [questionFor("q-1", "skipped")],
  });
}

const skipButton = () => screen.getByRole("button", { name: /^skip$/i });
const confirmButton = () => screen.getByRole("button", { name: /^confirm/i });
const rerunButton = () => screen.getByRole("button", { name: /re-run analysis/i });
const submitButton = () => screen.getByRole("button", { name: /submit answer/i });
const patchesOf = <T extends { method: string }>(calls: T[]) => calls.filter((c) => c.method === "PATCH");
const postsTo = <T extends { method: string; url: string }>(calls: T[], part: string) => calls.filter((c) => c.method === "POST" && c.url.includes(part));

/** Holds one kind of request open, and answers it with `settle` once released. */
function gated(match: (url: string, method: string) => boolean, settle: () => Response) {
  const gate = deferred();
  const handler = (url: string, method: string) => (match(url, method) ? gate.promise.then(settle) : undefined);
  return { gate, handler };
}

/**
 * Holds one kind of write open; once it has been released and has succeeded, the next GET of the Brief returns `nextBrief()` - the server's state after that write
 * (revision +1, exactly as the real draft write does). Without it a mock leaves the Brief unchanged and a "saved" edit would still look unsaved.
 */
function gatedWrite(match: (url: string, method: string) => boolean, nextBrief: () => unknown) {
  const gate = deferred();
  let written = false;
  const handler = (url: string, method: string) => {
    if (match(url, method)) {
      return gate.promise.then(() => {
        written = true;
        return okJson({});
      });
    }
    if (written && method === "GET" && url.includes("/canonical-brief/current")) return okJson({ canonicalBrief: nextBrief() });
    return undefined;
  };
  return { gate, handler };
}

/** The eligible brief as the server holds it after its accepted recommendation was dismissed instead (revision 2). */
function dismissedBrief() {
  return { ...eligibleBrief(), revision: 2, recommendationDecisions: [{ ...decisionFor("rec-1", "ignored"), id: "dec-1" }] };
}

/** The eligible brief as the server would return it once confirmed. */
function approvedBrief() {
  return { ...eligibleBrief(), status: "approved", confirmedAt: now };
}

/** A Confirm POST held open until released; once it has succeeded, `serveAfter` decides what the next GET of the brief returns. */
function confirmFlow(serveAfter: () => Response | Promise<Response> | undefined) {
  const gate = deferred();
  let confirmed = false;
  const handler = (url: string, method: string) => {
    if (method === "POST" && url.includes("/confirm")) {
      return gate.promise.then(() => {
        confirmed = true;
        return okJson({});
      });
    }
    if (confirmed && method === "GET" && url.includes("/canonical-brief/current")) return serveAfter();
    return undefined;
  };
  return { gate, handler };
}

const isDecisionPatch = (url: string, method: string) => method === "PATCH" && url.includes("/recommendations/");
const isAnswerPatch = (url: string, method: string) => method === "PATCH" && url.includes("/questions/");
const isConfirmPost = (url: string, method: string) => method === "POST" && url.includes("/confirm");
const isQuotePost = (url: string, method: string) => method === "POST" && url.includes("/quotes");

describe("CanonicalBriefPanel - mutual exclusion between Brief operations (UX-3C.4-D-Fix1)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("decision then Confirm in the same tick: Confirm is refused, and works once the decision settles (on the acknowledged revision)", async () => {
    const { gate, handler } = gatedWrite(isDecisionPatch, dismissedBrief);
    const calls = mockBrief(eligibleBrief(), handler);
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    await openRecommendations();
    // An accepted recommendation is changed with "Dismiss instead" (there is no bare Accept on it).
    const change = await screen.findByRole("button", { name: /^dismiss instead$/i });
    expect(screen.queryByRole("button", { name: /^accept$/i })).not.toBeInTheDocument();
    await waitFor(() => expect(confirmButton()).not.toBeDisabled());
    act(() => {
      change.click();
      confirmButton().click();
    });
    expect(postsTo(calls, "/confirm")).toHaveLength(0);
    await waitFor(() => expect(patchesOf(calls)).toHaveLength(1));
    expect(JSON.parse(patchesOf(calls)[0]!.body ?? "{}")).toEqual({ action: "ignored", expectedRevision: 1 });
    expect(confirmButton()).toBeDisabled();
    gate.resolve();
    await waitFor(() => expect(confirmButton()).not.toBeDisabled());
    // The own write was acknowledged (revision 1 -> 2): no false "changed somewhere else", and Confirm is sent for the revision the user now sees.
    expect(screen.queryByText(/changed somewhere else/i)).not.toBeInTheDocument();
    fireEvent.click(confirmButton());
    await waitFor(() => expect(postsTo(calls, "/confirm")).toHaveLength(1));
    expect(JSON.parse(postsTo(calls, "/confirm")[0]!.body ?? "{}")).toEqual({ expectedRevision: 2 });
  });

  it("Confirm then decision in the same tick: the decision is refused and its controls are disabled while Confirm is pending", async () => {
    const { gate, handler } = confirmFlow(() => okJson({ canonicalBrief: approvedBrief() }));
    const calls = mockBrief(eligibleBrief(), handler);
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    await openRecommendations();
    await openQuestions();
    const change = await screen.findByRole("button", { name: /^dismiss instead$/i });
    await waitFor(() => expect(confirmButton()).not.toBeDisabled());
    act(() => {
      confirmButton().click();
      change.click();
    });
    expect(patchesOf(calls)).toHaveLength(0);
    await waitFor(() => expect(postsTo(calls, "/confirm")).toHaveLength(1));
    await waitFor(() => expect(change).toBeDisabled());
    expect(screen.getByRole("button", { name: /^edit$/i })).toBeDisabled();
    expect(screen.getByRole("button", { name: /^skip$/i })).toBeDisabled();
    gate.resolve();
    // The confirmed brief is read-only: the decision controls are gone, and nothing was saved.
    await waitFor(() => expect(screen.queryByRole("button", { name: /^dismiss instead$/i })).not.toBeInTheDocument());
    expect(patchesOf(calls)).toHaveLength(0);
  });

  it("typing an answer makes Confirm unavailable at once, so a typed answer and Confirm can never be submitted together (same tick, either order)", async () => {
    // R5.FIX3: the old scenario (type, then press Confirm while the answer saves) is no longer reachable - an unsaved typed answer disables Confirm (R5.FIX2 F3).
    // What must still hold, through the real UI: Confirm is refused in either click order and exactly one answer request is made.
    const { gate, handler } = gatedWrite(isAnswerPatch, () => ({ ...eligibleBrief(), revision: 2, clarificationQuestions: [questionFor("q-1", "answered", "Later answer")] }));
    const calls = mockBrief(eligibleBrief(), handler);
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    await openQuestions();
    await waitFor(() => expect(confirmButton()).not.toBeDisabled());
    fireEvent.change(await screen.findByLabelText(/your answer to: question q-1/i), { target: { value: "Later answer" } });
    await waitFor(() => expect(confirmButton()).toBeDisabled());
    act(() => {
      submitButton().click();
      confirmButton().click();
    });
    expect(postsTo(calls, "/confirm")).toHaveLength(0);
    await waitFor(() => expect(patchesOf(calls)).toHaveLength(1));
    expect(confirmButton()).toBeDisabled();
    gate.resolve();
    await waitFor(() => expect(confirmButton()).not.toBeDisabled());
    expect(postsTo(calls, "/confirm")).toHaveLength(0);
    expect(patchesOf(calls)).toHaveLength(1);
  });

  it("Skip then Confirm in the same tick: Confirm is refused (the answer path is still lock-protected without any typed text)", async () => {
    const { gate, handler } = gatedWrite(isAnswerPatch, () => ({ ...eligibleBrief(), revision: 2 }));
    const calls = mockBrief(eligibleBrief(), handler);
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    await openQuestions();
    await waitFor(() => expect(confirmButton()).not.toBeDisabled());
    act(() => {
      skipButton().click();
      confirmButton().click();
    });
    expect(postsTo(calls, "/confirm")).toHaveLength(0);
    await waitFor(() => expect(patchesOf(calls)).toHaveLength(1));
    expect(JSON.parse(patchesOf(calls)[0]!.body ?? "{}")).toEqual({ status: "skipped", expectedRevision: 1 });
    expect(confirmButton()).toBeDisabled();
    gate.resolve();
    await waitFor(() => expect(confirmButton()).not.toBeDisabled());
    expect(postsTo(calls, "/confirm")).toHaveLength(0);
  });

  it("Confirm then Skip in the same tick: the answer request is refused and a typed-but-unsent answer never reaches the server", async () => {
    const { gate, handler } = gated(isConfirmPost, () => okJson({}));
    const calls = mockBrief(eligibleBrief(), handler);
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    await openQuestions();
    await waitFor(() => expect(confirmButton()).not.toBeDisabled());
    act(() => {
      confirmButton().click();
      skipButton().click();
    });
    expect(patchesOf(calls)).toHaveLength(0);
    await waitFor(() => expect(postsTo(calls, "/confirm")).toHaveLength(1));
    expect(skipButton()).toBeDisabled();
    expect(submitButton()).toBeDisabled();
    expect(patchesOf(calls)).toHaveLength(0);
    gate.resolve();
  });

  it("decision then Re-run in the same tick: no quote is requested", async () => {
    const { gate, handler } = gatedWrite(isDecisionPatch, dismissedBrief);
    const calls = mockBrief(eligibleBrief(), handler);
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    await openRecommendations();
    const change = await screen.findByRole("button", { name: /^dismiss instead$/i });
    act(() => {
      change.click();
      rerunButton().click();
    });
    expect(postsTo(calls, "/quotes")).toHaveLength(0);
    await waitFor(() => expect(patchesOf(calls)).toHaveLength(1));
    expect(rerunButton()).toBeDisabled();
    gate.resolve();
    await waitFor(() => expect(rerunButton()).not.toBeDisabled());
    expect(postsTo(calls, "/quotes")).toHaveLength(0);
  });

  it("Re-run then decision in the same tick: the decision is refused, and the lock is released when the start fails", async () => {
    const { gate, handler } = gated(isQuotePost, () => failJson());
    const calls = mockBrief(eligibleBrief(), handler);
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    await openRecommendations();
    const change = await screen.findByRole("button", { name: /^dismiss instead$/i });
    act(() => {
      rerunButton().click();
      change.click();
    });
    expect(patchesOf(calls)).toHaveLength(0);
    await waitFor(() => expect(postsTo(calls, "/quotes")).toHaveLength(1));
    await waitFor(() => expect(change).toBeDisabled());
    gate.resolve();
    await waitFor(() => expect(change).not.toBeDisabled());
    fireEvent.click(change);
    await waitFor(() => expect(patchesOf(calls)).toHaveLength(1));
    expect(calls.some((c) => c.url.includes("/generation/courses/course-1/jobs"))).toBe(false);
  });

  it("Confirm then Re-run in the same tick: no quote is requested", async () => {
    const { gate, handler } = confirmFlow(() => okJson({ canonicalBrief: approvedBrief() }));
    const calls = mockBrief(eligibleBrief(), handler);
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    await openRecommendations();
    await waitFor(() => expect(confirmButton()).not.toBeDisabled());
    act(() => {
      confirmButton().click();
      rerunButton().click();
    });
    expect(postsTo(calls, "/quotes")).toHaveLength(0);
    await waitFor(() => expect(postsTo(calls, "/confirm")).toHaveLength(1));
    expect(rerunButton()).toBeDisabled();
    gate.resolve();
    await waitFor(() => expect(screen.queryByRole("button", { name: /re-run analysis/i })).not.toBeInTheDocument());
    expect(postsTo(calls, "/quotes")).toHaveLength(0);
  });

  it("Re-run then Confirm in the same tick: Confirm is refused", async () => {
    const { gate, handler } = gated(isQuotePost, () => failJson());
    const calls = mockBrief(eligibleBrief(), handler);
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    await openRecommendations();
    await waitFor(() => expect(confirmButton()).not.toBeDisabled());
    act(() => {
      rerunButton().click();
      confirmButton().click();
    });
    expect(postsTo(calls, "/confirm")).toHaveLength(0);
    await waitFor(() => expect(postsTo(calls, "/quotes")).toHaveLength(1));
    expect(confirmButton()).toBeDisabled();
    gate.resolve();
    await waitFor(() => expect(confirmButton()).not.toBeDisabled());
    expect(postsTo(calls, "/confirm")).toHaveLength(0);
  });

  it("refuses a second Re-run click in the same tick", async () => {
    const { gate, handler } = gated(isQuotePost, () => failJson());
    const calls = mockBrief(eligibleBrief(), handler);
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    await openRecommendations();
    const rerun = rerunButton();
    act(() => {
      rerun.click();
      rerun.click();
    });
    await waitFor(() => expect(postsTo(calls, "/quotes")).toHaveLength(1));
    gate.resolve();
    // Let the failed start settle inside the test (it releases the lock and re-enables Re-run) instead of after it has ended.
    await waitFor(() => expect(rerunButton()).not.toBeDisabled());
    expect(postsTo(calls, "/quotes")).toHaveLength(1);
  });

  it("refuses a second Confirm click in the same tick", async () => {
    const { gate, handler } = gated(isConfirmPost, () => okJson({}));
    const calls = mockBrief(eligibleBrief(), handler);
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    await openRecommendations();
    await waitFor(() => expect(confirmButton()).not.toBeDisabled());
    const confirm = confirmButton();
    act(() => {
      confirm.click();
      confirm.click();
    });
    await waitFor(() => expect(postsTo(calls, "/confirm")).toHaveLength(1));
    gate.resolve();
  });

  it("releases the lock after a failed Confirm so decisions work again", async () => {
    const calls = mockBrief(eligibleBrief(), (url, method) => (isConfirmPost(url, method) ? failJson() : undefined));
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    await openRecommendations();
    const change = await screen.findByRole("button", { name: /^dismiss instead$/i });
    await waitFor(() => expect(confirmButton()).not.toBeDisabled());
    fireEvent.click(confirmButton());
    await waitFor(() => expect(postsTo(calls, "/confirm")).toHaveLength(1));
    await waitFor(() => expect(change).not.toBeDisabled());
    fireEvent.click(change);
    await waitFor(() => expect(patchesOf(calls)).toHaveLength(1));
  });
});

describe("CanonicalBriefPanel - saved empty values and presentation (UX-3C.4-D-Fix1)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const savedEmptyEdit = { ...decisionFor("rec-1", "edited"), id: "dec-1", editedValueJson: {} };

  it("shows an explicitly saved empty edit honestly, not the original suggestion, and offers no Edit", async () => {
    mockBrief(briefFixture({ aiAnalysisJson: [EDITABLE_REC], recommendationDecisions: [savedEmptyEdit], clarificationQuestions: [] }));
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    await screen.findByText("Narrow the audience");
    const row = rowOf("Narrow the audience");
    expect(within(row).getByText("Your edited value")).toBeInTheDocument();
    expect(within(row).getByText("Saved as an empty value (no properties).")).toBeInTheDocument();
    expect(within(row).queryByText("Preferred lesson minutes")).not.toBeInTheDocument();
    expect(within(row).queryByText("Suggested value")).not.toBeInTheDocument();
    await openRecommendations();
    // Nothing in an empty value can be changed with a structured control, so no Edit (or Edit again) is offered. The decision is already "edited", so the row offers only
    // the explicit changes of decision - never a bare Accept (which would silently replace the saved empty value).
    expect(within(row).queryByRole("button", { name: /^edit$/i })).not.toBeInTheDocument();
    expect(within(row).queryByRole("button", { name: /^edit again$/i })).not.toBeInTheDocument();
    expect(within(row).getByText(/can't be edited directly/i)).toBeInTheDocument();
    expect(within(row).queryByRole("button", { name: /^accept$/i })).not.toBeInTheDocument();
    expect(within(row).getByRole("button", { name: /^use the suggested value instead$/i })).toBeInTheDocument();
    expect(within(row).getByRole("button", { name: /^dismiss instead$/i })).toBeInTheDocument();
  });

  it("offers no Edit for a saved empty edit when the recommendation has no suggestion at all, and still shows it as saved empty", async () => {
    mockBrief(briefFixture({ recommendationDecisions: [savedEmptyEdit], clarificationQuestions: [] }));
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    await openRecommendations();
    expect(await screen.findByText("Saved as an empty value (no properties).")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^edit$/i })).not.toBeInTheDocument();
  });

  it("offers no Edit and explains it for a recommendation with no suggested value at all, keeping Accept and Dismiss", async () => {
    mockBrief(briefFixture({ aiAnalysisJson: [{ key: "rec-1", kind: "recommendation", summary: "No value here" }], clarificationQuestions: [] }));
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    await screen.findByText("No value here");
    expect(screen.queryByRole("button", { name: /^edit$/i })).not.toBeInTheDocument();
    expect(screen.getByText(/no specific value to change/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^accept$/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^dismiss$/i })).toBeInTheDocument();
  });

  it("shows every present value, including false, zero, empty text, empty lists, empty objects and null", async () => {
    mockBrief(
      briefFixture({
        aiAnalysisJson: [
          { key: "rec-1", kind: "recommendation", summary: "Falsy values", suggestedValueJson: { flag: false, zero: 0, text: "", list: [], nothing: null, obj: {} } },
        ],
        clarificationQuestions: [],
      }),
    );
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    await screen.findByText("Falsy values");
    const row = rowOf("Falsy values");
    expect(within(row).getByText("Flag")).toBeInTheDocument();
    expect(within(row).getByText("No")).toBeInTheDocument();
    expect(within(row).getByText("0")).toBeInTheDocument();
    expect(within(row).getByText("Empty text")).toBeInTheDocument();
    // R5.FIX2 U6: an explicitly stored empty list / empty object is described as what it is, not as "None" (which reads like a decision or a missing value).
    expect(within(row).getByText("No items")).toBeInTheDocument();
    expect(within(row).getByText("No details")).toBeInTheDocument();
    expect(within(row).queryByText("None")).not.toBeInTheDocument();
    expect(within(row).getByText("Not set")).toBeInTheDocument();
    expect(within(row).queryByText(/no specific value to change/i)).not.toBeInTheDocument();
    expect(within(row).getByRole("button", { name: /^edit$/i })).toBeInTheDocument();
  });
});

describe("CanonicalBriefPanel - failed refresh and cached data (UX-3C.4-D-Fix1)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("keeps the workspace, other drafts and answers when a save succeeds but the refresh fails, then recovers with a read-only retry", async () => {
    let failRefresh = false;
    const calls = mockBrief(twoEditableBrief({ clarificationQuestions: [questionFor("q-1", "pending")] }), (url, method) => {
      if (method === "GET" && url.includes("/canonical-brief/current") && failRefresh) return failJson();
      if (method === "PATCH" && url.includes("/recommendations/dec-ra")) return okJson({});
      return undefined;
    });
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    await screen.findByText("First rec");
    fireEvent.click(within(rowOf("First rec")).getByRole("button", { name: /^edit$/i }));
    fireEvent.click(within(rowOf("Second rec")).getByRole("button", { name: /^edit$/i }));
    fireEvent.change(within(rowOf("First rec")).getByLabelText("Lesson minutes"), { target: { value: "20" } });
    fireEvent.change(within(rowOf("Second rec")).getByLabelText("Audience"), { target: { value: "Keep me" } });
    const answer = screen.getByLabelText(/your answer to: question q-1/i) as HTMLTextAreaElement;
    fireEvent.change(answer, { target: { value: "Pending answer" } });

    failRefresh = true;
    fireEvent.click(within(rowOf("First rec")).getByRole("button", { name: "Save changes" }));
    expect(await screen.findByText(/your change was saved, but we couldn't refresh this brief/i)).toBeInTheDocument();

    expect(screen.queryByText("Could not load the canonical brief.")).not.toBeInTheDocument();
    expect(within(rowOf("First rec")).queryByRole("button", { name: "Save changes" })).not.toBeInTheDocument();
    // The write succeeded and the notice says only the refresh failed: it is confirmed on its own row, and nowhere else.
    expect(within(rowOf("First rec")).getByText("Changes saved")).toBeInTheDocument();
    expect(within(rowOf("Second rec")).queryByText("Changes saved")).not.toBeInTheDocument();
    expect(within(rowOf("Second rec")).getByLabelText("Audience")).toHaveValue("Keep me");
    expect(answer.value).toBe("Pending answer");
    expect(within(rowOf("Second rec")).getByRole("button", { name: "Save changes" })).toBeDisabled();
    expect(within(rowOf("First rec")).getByRole("button", { name: /^accept$/i })).toBeDisabled();
    expect(submitButton()).toBeDisabled();
    expect(rerunButton()).toBeDisabled();
    expect(patchesOf(calls)).toHaveLength(1);

    failRefresh = false;
    fireEvent.click(screen.getByRole("button", { name: /retry refresh/i }));
    await waitFor(() => expect(screen.queryByText(/couldn't refresh this brief/i)).not.toBeInTheDocument());
    expect(within(rowOf("First rec")).getByRole("button", { name: /^accept$/i })).not.toBeDisabled();
    expect(within(rowOf("Second rec")).getByLabelText("Audience")).toHaveValue("Keep me");
    expect(answer.value).toBe("Pending answer");
    expect(patchesOf(calls)).toHaveLength(1);
    expect(calls.filter((c) => c.method !== "GET" && c.method !== "PATCH")).toHaveLength(0);
  });

  it("says plainly that it could not refresh, without claiming a save, when no change was made", async () => {
    let failRefresh = false;
    mockBrief(briefFixture(), (url, method) => (method === "GET" && url.includes("/canonical-brief/current") && failRefresh ? failJson() : undefined));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <CanonicalBriefPanel courseId="course-1" />
      </QueryClientProvider>,
    );
    await screen.findByText("Narrow the audience");
    failRefresh = true;
    await act(async () => {
      await client.invalidateQueries({ queryKey: ["canonical-brief", "course-1"] });
    });
    expect(await screen.findByText(/we couldn't refresh this brief/i)).toBeInTheDocument();
    expect(screen.queryByText(/your change was saved/i)).not.toBeInTheDocument();
    expect(screen.getByText("Narrow the audience")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^accept$/i })).toBeDisabled();
    expect(confirmButton()).toBeDisabled();
  });

  it("keeps the full-panel error when the first load fails and there is nothing cached", async () => {
    mockBrief(briefFixture(), (url, method) => (method === "GET" && url.includes("/canonical-brief/current") ? failJson() : undefined));
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    expect(await screen.findByText("Could not load the canonical brief.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /retry refresh/i })).not.toBeInTheDocument();
  });

  it("does not let a response from an older version change the newer version's review", async () => {
    const gate = deferred();
    let served = "v1";
    const second = briefFixture({
      id: "brief-2",
      version: 2,
      aiAnalysisJson: [{ key: "rec-2", kind: "recommendation", summary: "New version rec", suggestedValueJson: { lessonMinutes: 5 } }],
      recommendationDecisions: [decisionFor("rec-2", "pending")],
      clarificationQuestions: [],
    });
    mockBrief(
      briefFixture({ aiAnalysisJson: [EDITABLE_REC], clarificationQuestions: [] }),
      (url, method) => {
        if (method === "PATCH" && url.includes("/recommendations/dec-1")) return gate.promise.then(() => { served = "v2"; return okJson({}); });
        if (method === "GET" && url.includes("/canonical-brief/current") && served === "v2") return okJson({ canonicalBrief: second });
        return undefined;
      },
    );
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    fireEvent.click(await screen.findByRole("button", { name: /^edit$/i }));
    fireEvent.change(screen.getByLabelText("Preferred lesson minutes"), { target: { value: "14" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    gate.resolve();
    expect(await screen.findByText("New version rec")).toBeInTheDocument();
    const row = rowOf("New version rec");
    expect(within(row).queryByRole("button", { name: "Save changes" })).not.toBeInTheDocument();
    expect(within(row).queryByRole("alert")).not.toBeInTheDocument();
    // The older version's save result must not announce success on the newer version.
    expect(screen.queryByText("Changes saved")).not.toBeInTheDocument();
    await waitFor(() => expect(within(row).getByRole("button", { name: /^accept$/i })).not.toBeDisabled());
  });
});

describe("CanonicalBriefPanel - confirmation synchronization (UX-3C.4-D-Fix2)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("keeps every mutation unavailable while the post-confirm refresh is pending, then shows the confirmed read-only brief", async () => {
    const getGate = deferred();
    const { gate, handler } = confirmFlow(() => getGate.promise.then(() => okJson({ canonicalBrief: approvedBrief() })));
    const calls = mockBrief(eligibleBrief(), handler);
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    await openRecommendations();
    await openQuestions();
    const change = await screen.findByRole("button", { name: /^dismiss instead$/i });
    // R5.FIX3: an unsaved typed answer blocks Confirm, so no draft can exist at this point; the question's field is simply empty.
    expect(screen.getByLabelText(/your answer to: question q-1/i)).toHaveValue("");
    await waitFor(() => expect(confirmButton()).not.toBeDisabled());
    fireEvent.click(confirmButton());
    gate.resolve();

    // The POST has succeeded; the authoritative GET is still deferred.
    await waitFor(() => expect(calls.filter((c) => c.method === "GET" && c.url.includes("/canonical-brief/current")).length).toBeGreaterThan(1));
    expect(postsTo(calls, "/confirm")).toHaveLength(1);
    for (const name of [/^dismiss instead$/i, /^edit$/i, /^skip$/i, /submit answer/i, /re-run analysis/i]) {
      expect(screen.getByRole("button", { name })).toBeDisabled();
    }
    expect(confirmButton()).toBeDisabled();
    act(() => {
      confirmButton().click();
      change.click();
    });
    fireEvent.click(change);
    expect(postsTo(calls, "/confirm")).toHaveLength(1);
    expect(patchesOf(calls)).toHaveLength(0);
    expect(postsTo(calls, "/quotes")).toHaveLength(0);

    getGate.resolve();
    await waitFor(() => expect(screen.queryByRole("button", { name: /^dismiss instead$/i })).not.toBeInTheDocument());
    expect(screen.queryByRole("button", { name: /^confirm/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /re-run analysis/i })).not.toBeInTheDocument();
    expect(screen.queryByText(/couldn't refresh/i)).not.toBeInTheDocument();
    expect(postsTo(calls, "/confirm")).toHaveLength(1);
  });

  it("does not report a failed confirmation when only the refresh failed, keeps the cached brief and the question field, and retries with a GET only", async () => {
    let refresh: "fail" | "ok" = "fail";
    const { gate, handler } = confirmFlow(() => (refresh === "fail" ? failJson() : okJson({ canonicalBrief: approvedBrief() })));
    const calls = mockBrief(eligibleBrief(), handler);
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    const answer = (await screen.findByLabelText(/your answer to: question q-1/i)) as HTMLTextAreaElement;
    await openRecommendations();
    await openQuestions();
    // R5.FIX3: a typed (unsaved) answer would block Confirm, so the field is untouched when Confirm is pressed; it must still be the same, untouched element afterwards.
    expect(answer.value).toBe("");
    await waitFor(() => expect(confirmButton()).not.toBeDisabled());
    fireEvent.click(confirmButton());
    gate.resolve();

    expect(await screen.findByText(/your confirmation was saved, but we couldn't refresh this brief/i)).toBeInTheDocument();
    expect(screen.queryByText(/could not confirm|boom/i)).not.toBeInTheDocument();
    expect(screen.getByText("Narrow the audience")).toBeInTheDocument();
    expect(answer.isConnected).toBe(true);
    expect(answer.value).toBe("");
    for (const name of [/^dismiss instead$/i, /^skip$/i, /re-run analysis/i]) {
      expect(screen.getByRole("button", { name })).toBeDisabled();
    }
    expect(confirmButton()).toBeDisabled();
    expect(postsTo(calls, "/confirm")).toHaveLength(1);

    refresh = "ok";
    fireEvent.click(screen.getByRole("button", { name: /retry refresh/i }));
    await waitFor(() => expect(screen.queryByRole("button", { name: /^dismiss instead$/i })).not.toBeInTheDocument());
    expect(screen.queryByText(/couldn't refresh this brief/i)).not.toBeInTheDocument();
    expect(calls.filter((c) => c.method !== "GET")).toHaveLength(1);
    expect(postsTo(calls, "/confirm")).toHaveLength(1);
  });

  it("fails closed when the refreshed brief is still editable after a successful confirm, until it shows as confirmed", async () => {
    let serveApproved = false;
    const { gate, handler } = confirmFlow(() => (serveApproved ? okJson({ canonicalBrief: approvedBrief() }) : undefined));
    const calls = mockBrief(eligibleBrief(), handler);
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    await openRecommendations();
    const accept = await screen.findByRole("button", { name: /^dismiss instead$/i });
    await waitFor(() => expect(confirmButton()).not.toBeDisabled());
    fireEvent.click(confirmButton());
    gate.resolve();

    expect(await screen.findByText(/doesn't show as confirmed yet/i)).toBeInTheDocument();
    expect(accept).toBeDisabled();
    expect(confirmButton()).toBeDisabled();
    expect(rerunButton()).toBeDisabled();
    act(() => {
      accept.click();
    });
    expect(patchesOf(calls)).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: /retry refresh/i }));
    expect(await screen.findByText(/doesn't show as confirmed yet/i)).toBeInTheDocument();
    expect(accept).toBeDisabled();

    serveApproved = true;
    fireEvent.click(screen.getByRole("button", { name: /retry refresh/i }));
    await waitFor(() => expect(screen.queryByRole("button", { name: /^dismiss instead$/i })).not.toBeInTheDocument());
    expect(screen.queryByText(/doesn't show as confirmed yet/i)).not.toBeInTheDocument();
    expect(postsTo(calls, "/confirm")).toHaveLength(1);
  });

  it("does not let a confirmation of an older version hold a newer version", async () => {
    const second = briefFixture({
      id: "brief-2",
      version: 2,
      aiAnalysisJson: [{ key: "rec-2", kind: "recommendation", summary: "New version rec", suggestedValueJson: { lessonMinutes: 5 } }],
      recommendationDecisions: [decisionFor("rec-2", "pending")],
      clarificationQuestions: [],
    });
    const { gate, handler } = confirmFlow(() => okJson({ canonicalBrief: second }));
    const calls = mockBrief(eligibleBrief(), handler);
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    await openRecommendations();
    await waitFor(() => expect(confirmButton()).not.toBeDisabled());
    fireEvent.click(confirmButton());
    gate.resolve();

    expect(await screen.findByText("New version rec")).toBeInTheDocument();
    await waitFor(() => expect(within(rowOf("New version rec")).getByRole("button", { name: /^accept$/i })).not.toBeDisabled());
    expect(screen.queryByText(/doesn't show as confirmed yet/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/couldn't refresh/i)).not.toBeInTheDocument();
    expect(postsTo(calls, "/confirm")).toHaveLength(1);
  });

  it("releases the lock after a failed confirm, shows the error, and lets Confirm be tried again", async () => {
    let attempts = 0;
    const calls = mockBrief(eligibleBrief(), (url, method) => {
      if (isConfirmPost(url, method)) {
        attempts += 1;
        return attempts === 1 ? failJson() : okJson({});
      }
      return undefined;
    });
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    await openRecommendations();
    const accept = await screen.findByRole("button", { name: /^dismiss instead$/i });
    await waitFor(() => expect(confirmButton()).not.toBeDisabled());
    fireEvent.click(confirmButton());
    expect(await screen.findByText("boom")).toBeInTheDocument();
    await waitFor(() => expect(accept).not.toBeDisabled());
    expect(screen.queryByText(/confirmation was saved/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/doesn't show as confirmed yet/i)).not.toBeInTheDocument();
    expect(confirmButton()).not.toBeDisabled();

    fireEvent.click(confirmButton());
    await waitFor(() => expect(postsTo(calls, "/confirm")).toHaveLength(2));
    expect(patchesOf(calls)).toHaveLength(0);
  });

  it("keeps Re-run unavailable between a started job and its first poll, so no second quote can be requested", async () => {
    const jobGate = deferred();
    const queuedJob = {
      id: "job-9",
      courseId: "course-1",
      userId: "u1",
      stage: "brief_analysis",
      status: "queued",
      quoteId: "q1",
      idempotencyKey: "k",
      attempt: 1,
      errorCode: null,
      errorMessage: null,
      startedAt: null,
      completedAt: null,
      createdAt: now,
    };
    const calls = mockBrief(eligibleBrief(), (url, method) => {
      if (isQuotePost(url, method)) {
        return okJson({ quote: { id: "q1", workspaceId: "w1", courseId: "course-1", stage: "brief_analysis", estimatedCredits: 1, costDriversJson: {}, expiresAt: new Date(Date.now() + 600_000).toISOString(), createdAt: now } });
      }
      if (method === "POST" && url.includes("/generation/courses/course-1/jobs")) return okJson({ job: queuedJob });
      if (method === "GET" && url.includes("/generation/jobs/job-9")) return jobGate.promise.then(() => okJson({ job: queuedJob }));
      return undefined;
    });
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    await openRecommendations();
    fireEvent.click(rerunButton());
    fireEvent.click(await screen.findByRole("button", { name: /confirm and start/i }));
    await waitFor(() => expect(calls.some((c) => c.method === "GET" && c.url.includes("/generation/jobs/job-9"))).toBe(true));
    await act(async () => {});

    // The job exists but its first poll has not returned: the start lock is already released, the existing job restrictions must hold.
    expect(rerunButton()).toBeDisabled();
    act(() => {
      rerunButton().click();
    });
    expect(postsTo(calls, "/quotes")).toHaveLength(1);
    jobGate.resolve();
  });
});

describe("CanonicalBriefPanel - structured recommendation editing without raw JSON (UX-3C.4-D-Fix3)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("confirms Changes saved only after the save succeeds, shows the updated value, and clears the message when another change starts", async () => {
    let saved = false;
    const after = briefFixture({
      aiAnalysisJson: [EDITABLE_REC],
      recommendationDecisions: [{ ...decisionFor("rec-1", "edited"), id: "dec-1", editedValueJson: { preferredLessonMinutes: 14 } }],
      clarificationQuestions: [],
    });
    mockBrief(briefFixture({ aiAnalysisJson: [EDITABLE_REC], clarificationQuestions: [] }), (url, method) => {
      if (method === "PATCH" && url.includes("/recommendations/dec-1")) {
        saved = true;
        return okJson({ decision: { ...decisionFor("rec-1", "edited"), id: "dec-1", editedValueJson: { preferredLessonMinutes: 14 } } });
      }
      if (method === "GET" && url.includes("/canonical-brief/current") && saved) return okJson({ canonicalBrief: after });
      return undefined;
    });
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    fireEvent.click(await screen.findByRole("button", { name: /^edit$/i }));
    fireEvent.change(screen.getByLabelText("Preferred lesson minutes"), { target: { value: "14" } });
    expect(screen.queryByText("Changes saved")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));

    const notice = await screen.findByText("Changes saved");
    expect(notice).toHaveAttribute("role", "status");
    const row = rowOf("Narrow the audience");
    expect(within(row).getByText("Your edited value")).toBeInTheDocument();
    expect(within(row).getByText("14")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Save changes" })).not.toBeInTheDocument();

    // The recommendation is now "Edited": its action is "Edit again" (never a bare Edit or Accept), and the original suggestion is not offered as a primary action.
    expect(within(row).queryByRole("button", { name: /^edit$/i })).not.toBeInTheDocument();
    expect(within(row).queryByRole("button", { name: /^accept$/i })).not.toBeInTheDocument();
    await waitFor(() => expect(within(row).getByRole("button", { name: /^edit again$/i })).not.toBeDisabled());
    fireEvent.click(within(row).getByRole("button", { name: /^edit again$/i }));
    expect(screen.queryByText("Changes saved")).not.toBeInTheDocument();
    expect(within(row).getByLabelText("Preferred lesson minutes")).toHaveValue("14");
  });

  it("clears a failed save's message when the edit is cancelled, sends no second request, and restarts from the stored value", async () => {
    const calls = mockBrief(briefFixture({ aiAnalysisJson: [EDITABLE_REC], clarificationQuestions: [] }), (url, method) =>
      method === "PATCH" && url.includes("/recommendations/dec-1") ? failJson() : undefined,
    );
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    fireEvent.click(await screen.findByRole("button", { name: /^edit$/i }));
    fireEvent.change(screen.getByLabelText("Preferred lesson minutes"), { target: { value: "25" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("We couldn't save this decision.");

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByText("Changes saved")).not.toBeInTheDocument();
    expect(patchesOf(calls)).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: /^edit$/i }));
    expect(screen.getByLabelText("Preferred lesson minutes")).toHaveValue("10");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("offers no editor for a value with nothing it can edit, shows it read-only, and still accepts it unchanged", async () => {
    const calls = mockBrief(
      briefFixture({
        aiAnalysisJson: [{ key: "rec-1", kind: "recommendation", summary: "Complex only", suggestedValueJson: { nested: { x: 1 }, nothing: null } }],
        clarificationQuestions: [],
      }),
    );
    renderWithQueryClient(<CanonicalBriefPanel courseId="course-1" />);
    await screen.findByText("Complex only");
    const row = rowOf("Complex only");
    expect(within(row).getByText("Suggested value")).toBeInTheDocument();
    expect(within(row).getByText("Not set")).toBeInTheDocument();
    expect(within(row).queryByRole("button", { name: /^edit$/i })).not.toBeInTheDocument();
    expect(within(row).getByText(/can't be edited directly/i)).toBeInTheDocument();
    expect(within(row).getByRole("button", { name: /^dismiss$/i })).toBeInTheDocument();

    fireEvent.click(within(row).getByRole("button", { name: /^accept$/i }));
    await waitFor(() => expect(patchesOf(calls)).toHaveLength(1));
    expect(JSON.parse(calls.find((c) => c.method === "PATCH")?.body ?? "{}")).toEqual({ action: "accepted", expectedRevision: 1 });
  });
});
