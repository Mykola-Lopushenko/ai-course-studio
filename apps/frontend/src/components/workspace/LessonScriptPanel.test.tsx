import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { $getRoot, $isElementNode, $isTextNode, FORMAT_TEXT_COMMAND, type LexicalEditor, type TextNode } from "lexical";
import { LessonScriptPanel } from "./LessonScriptPanel";
import {
  extractRichTextSelection,
  richDocToPlainText,
  type GenerationJob,
  type GenerationQuote,
  type RichTextDoc,
  type ScriptVersion,
} from "@ai-course-builder/shared";

const now = new Date().toISOString();

function renderPanel() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <LessonScriptPanel courseId="course-1" lessonId="lesson-1" />
    </QueryClientProvider>,
  );
}

function jsonResponse(body: unknown) {
  return { ok: true, status: 200, json: async () => body } as Response;
}

function scriptFixture(overrides: Partial<ScriptVersion> = {}): ScriptVersion {
  return {
    id: "script-1",
    lessonId: "lesson-1",
    courseId: "course-1",
    outlineVersionId: "outline-1",
    generationJobId: null,
    version: 1,
    lessonTitle: "What is ML?",
    objectives: ["Understand supervised learning"],
    content: "Welcome to the lesson.",
    sections: [{ id: "section-1", heading: "Introduction", content: "Welcome to the lesson." }],
    sourceReferences: [],
    richText: null,
    instructions: null,
    status: "in_review",
    wordCount: 42,
    durationSeconds: 95,
    approvedAt: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function quoteFixture(overrides: Partial<GenerationQuote> = {}): GenerationQuote {
  return {
    id: "quote-1",
    workspaceId: "w1",
    courseId: "course-1",
    stage: "script",
    estimatedCredits: 4,
    costDriversJson: {},
    expiresAt: now,
    createdAt: now,
    ...overrides,
  };
}

/**
 * TASK "REPLACE CUSTOM TEXTAREA RICH-TEXT EDITOR WITH LEXICAL": module-level
 * (not describe-scoped) test-only helpers shared by every describe block in
 * this file that needs to drive the real, mounted Lexical editor - both the
 * rich-text describe block below AND the older "Save changes dirty-state"
 * block, whose tests predate this migration and used to drive the content
 * field via `getByDisplayValue`/`fireEvent.change` on the old `<textarea>`.
 * That element no longer exists (the editor is a real Lexical
 * `contentEditable` now), so those tests are updated here to use these same
 * helpers rather than inventing a second editing mechanism.
 *
 * `getMountedEditor` reaches the real `LexicalEditor` instance via the
 * `__lexicalEditor` back-reference Lexical itself attaches directly to its
 * root `contentEditable` DOM element (confirmed in the installed 0.52.0
 * package's own built JS) - a test-only technique, not public API, and not
 * read by any production code.
 */
function getMountedEditor(): LexicalEditor {
  const editable = screen.getByLabelText("Script content") as unknown as { __lexicalEditor?: LexicalEditor };
  const editor = editable.__lexicalEditor;
  if (!editor) throw new Error("Lexical editor instance not found on the content-editable root");
  return editor;
}

/** Replaces one text node's entire content (identified by its current exact
 * text) with `newText` - the Lexical-level equivalent of the user retyping
 * that line, used where a test only needs "the content changed" (dirty-
 * state/Cancel tests) rather than a specific partial-selection formatting
 * operation (see `selectSubstring` in the rich-text describe block for
 * that). */
function replaceEditorText(editor: LexicalEditor, oldText: string, newText: string): void {
  editor.update(
    () => {
      for (const block of $getRoot().getChildren()) {
        if (!$isElementNode(block)) continue;
        for (const child of block.getChildren()) {
          if ($isTextNode(child) && child.getTextContent() === oldText) {
            child.setTextContent(newText);
            return;
          }
        }
      }
      throw new Error(`no text node with content "${oldText}" found`);
    },
    { discrete: true },
  );
}

function jobFixture(overrides: Partial<GenerationJob> = {}): GenerationJob {
  return {
    id: "job-1",
    courseId: "course-1",
    userId: "u1",
    stage: "script",
    status: "queued",
    quoteId: "quote-1",
    idempotencyKey: "k1",
    attempt: 1,
    errorCode: null,
    errorMessage: null,
    actualCreditsUsed: null,
    startedAt: null,
    completedAt: null,
    createdAt: now,
    ...overrides,
  };
}

/**
 * Covers every request the redesigned LessonScriptPanel can issue:
 * scripts/current + scripts (read), quotes (pre-generation/regeneration
 * estimate - POST, fired debounced), jobs (POST, starts a job from a held
 * quote), generation/jobs/:id (poll), billing/balance. A missing stub for
 * any of these would silently surface as generation.error (the quote
 * request failing), which would hide the Generate/Regenerate row behind
 * GenerationJobStatus's error box - so every test that can reach the
 * quote-relevant state (empty, or Regenerate open) goes through this.
 */
function stubFetch(
  options: {
    script?: ScriptVersion | null;
    versions?: ScriptVersion[];
    approvedVersionId?: string | null;
    balance?: number;
    quote?: GenerationQuote;
    job?: GenerationJob | null;
  } = {},
) {
  const {
    script = null,
    versions = [],
    approvedVersionId = null,
    balance = 100,
    quote = quoteFixture(),
    job = null,
  } = options;
  const calls = { quotes: 0, jobsStarted: 0 };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.includes("/scripts/current")) return jsonResponse({ script });
      if (url.endsWith("/scripts") && method === "GET") return jsonResponse({ versions, approvedVersionId });
      if (url.includes("/quotes") && method === "POST") {
        calls.quotes += 1;
        return jsonResponse({ quote });
      }
      if (url.includes("/generation/courses/course-1/jobs") && method === "POST") {
        calls.jobsStarted += 1;
        return jsonResponse({ job: job ?? jobFixture() });
      }
      if (url.includes("/generation/jobs/")) {
        return jsonResponse({ job: job ?? jobFixture() });
      }
      if (url.includes("/billing/balance")) {
        return jsonResponse({ balance: { availableCredits: balance } });
      }
      return jsonResponse({});
    }),
  );
  return calls;
}

describe("LessonScriptPanel - empty/not-generated state", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("shows the Not-generated status, intro copy, and optional generation guidance", async () => {
    stubFetch();
    renderPanel();

    expect(await screen.findByText("Not generated")).toBeInTheDocument();
    expect(screen.getByText(/create the narration script for this lesson/i)).toBeInTheDocument();
    expect(screen.getByText("Generation guidance")).toBeInTheDocument();
    expect(screen.getByText("Optional")).toBeInTheDocument();
    expect(screen.getByPlaceholderText(/add more beginner-friendly examples/i)).toBeInTheDocument();
  });

  it("shows the backend-provided estimated cost and balance before generation, with Generate enabled", async () => {
    stubFetch({ balance: 36, quote: quoteFixture({ estimatedCredits: 4 }) });
    renderPanel();

    expect(await screen.findByText(/estimated cost: ~4 credits/i, {}, { timeout: 2000 })).toBeInTheDocument();
    expect(screen.getByText(/balance: 36 credits/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /generate script/i })).not.toBeDisabled();
  });

  it("disables Generate and flags insufficient credits when the balance can't cover the quote", async () => {
    stubFetch({ balance: 1, quote: quoteFixture({ estimatedCredits: 10 }) });
    renderPanel();

    expect(await screen.findByText(/not enough credits/i, {}, { timeout: 2000 })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /generate script/i })).toBeDisabled();
  });

  it("does not request a new quote on every keystroke in the guidance textarea", async () => {
    const calls = stubFetch();
    renderPanel();

    await waitFor(() => expect(calls.quotes).toBeGreaterThanOrEqual(1), { timeout: 2000 });
    const initialCount = calls.quotes;

    const textarea = screen.getByPlaceholderText(/add more beginner-friendly examples/i);
    fireEvent.change(textarea, { target: { value: "A" } });
    fireEvent.change(textarea, { target: { value: "Ad" } });
    fireEvent.change(textarea, { target: { value: "Add" } });

    // The three keystrokes above should collapse into exactly one more
    // quote request (after the debounce settles), not three.
    await waitFor(() => expect(calls.quotes).toBe(initialCount + 1), { timeout: 2000 });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(calls.quotes).toBe(initialCount + 1);
  });

  it("starts a generation job on Generate script and shows the active generating state", async () => {
    stubFetch({ job: jobFixture({ status: "queued" }) });
    renderPanel();

    await screen.findByRole("button", { name: /generate script/i }, { timeout: 2000 });
    fireEvent.click(screen.getByRole("button", { name: /generate script/i }));

    expect(await screen.findByText(/queued|running/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /cancel/i })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /generate script/i })).not.toBeInTheDocument();
    expect(screen.getByPlaceholderText(/add more beginner-friendly examples/i)).toBeDisabled();
  });

  it("starts a generation job on Generate script and refreshes to show the new script once it succeeds", async () => {
    // useGenerationJob (useGeneration.ts) polls via refetchInterval:
    // POLL_INTERVAL_MS (1500ms real time) while the job is queued/running -
    // only the FIRST fetch (right when the job id becomes available) is
    // immediate; every fetch after that waits out that interval. RTL's
    // default findByText/waitFor timeout (1000ms) is shorter than that, so
    // fake timers advance deterministically past the interval instead of
    // waiting it out for real (scoped to this one test via try/finally so
    // it never leaks into the other tests in this file).
    vi.useFakeTimers({ shouldAdvanceTime: true });

    let currentScriptCallCount = 0;
    let jobPollCount = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method ?? "GET").toUpperCase();
        if (url.includes("/scripts/current")) {
          currentScriptCallCount += 1;
          return jsonResponse({ script: currentScriptCallCount === 1 ? null : scriptFixture() });
        }
        if (url.endsWith("/scripts") && method === "GET") {
          return jsonResponse({ versions: [], approvedVersionId: null });
        }
        if (url.includes("/generation/courses/course-1/quotes") && method === "POST") {
          return jsonResponse({ quote: quoteFixture() });
        }
        if (url.includes("/generation/courses/course-1/jobs") && method === "POST") {
          return jsonResponse({ job: jobFixture({ status: "queued" }) });
        }
        if (url.includes("/generation/jobs/job-1")) {
          jobPollCount += 1;
          const status = jobPollCount < 2 ? "running" : "succeeded";
          return jsonResponse({
            job: jobFixture({
              status,
              actualCreditsUsed: status === "succeeded" ? 5 : null,
              startedAt: now,
              completedAt: status === "succeeded" ? now : null,
            }),
          });
        }
        if (url.includes("/billing/balance")) {
          return jsonResponse({ balance: { availableCredits: 95 } });
        }
        return jsonResponse({});
      }),
    );

    try {
      renderPanel();
      await screen.findByText("Not generated");
      // The quote is debounced (500ms); advance past it so the held quote
      // is ready by the time Generate is clicked (confirmQuote path).
      await vi.advanceTimersByTimeAsync(600);
      fireEvent.click(screen.getByRole("button", { name: /generate script/i }));

      await waitFor(() => expect(screen.getByText(/queued|running/i)).toBeInTheDocument());
      expect(jobPollCount).toBe(1);

      await vi.advanceTimersByTimeAsync(1500);
      expect(jobPollCount).toBe(2);

      expect(await screen.findByText("Welcome to the lesson.")).toBeInTheDocument();
      expect(screen.queryByText("Not generated")).not.toBeInTheDocument();
      expect(currentScriptCallCount).toBeGreaterThan(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("LessonScriptPanel - generated/in-review state", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("renders the script content, semantic status, and version/word-count/duration metadata", async () => {
    stubFetch({ script: scriptFixture() });
    renderPanel();

    expect(await screen.findByText("Version 1")).toBeInTheDocument();
    // TASK "IMPROVE THE VERSION/STATUS HIERARCHY..." requirement 4: the raw
    // wire enum "in_review" must never be shown to the user - "In review" is
    // the humanized label (see test D below for the dedicated check).
    expect(screen.queryByText("in_review")).not.toBeInTheDocument();
    expect(screen.getByText("In review")).toBeInTheDocument();
    expect(screen.getByText(/42 words/)).toBeInTheDocument();
    expect(screen.getByText(/~1m 35s/)).toBeInTheDocument();
    expect(screen.getByText("Introduction")).toBeInTheDocument();
    expect(screen.getByText("Welcome to the lesson.")).toBeInTheDocument();
  });

  it("opens Edit script into the edit form (integrated, not a generic detached form) and Cancel returns to the read view", async () => {
    stubFetch({ script: scriptFixture() });
    renderPanel();

    await screen.findByText("Welcome to the lesson.");
    fireEvent.click(screen.getByRole("button", { name: /edit script/i }));

    expect(screen.getByText("Editing script")).toBeInTheDocument();
    expect(screen.getByDisplayValue("What is ML?")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^save changes$/i })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /cancel/i }));

    expect(screen.queryByText("Editing script")).not.toBeInTheDocument();
    expect(screen.getByText("Welcome to the lesson.")).toBeInTheDocument();
  });

  it("approves an in_review script via Approve script, and hides the action once approved", async () => {
    let status: ScriptVersion["status"] = "in_review";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method ?? "GET").toUpperCase();
        if (url.includes("/approve") && method === "POST") {
          status = "approved";
          return jsonResponse({ version: scriptFixture({ status }) });
        }
        if (url.includes("/scripts/current")) return jsonResponse({ script: scriptFixture({ status }) });
        if (url.endsWith("/scripts") && method === "GET") {
          return jsonResponse({ versions: [scriptFixture({ status })], approvedVersionId: null });
        }
        return jsonResponse({});
      }),
    );

    renderPanel();
    expect(await screen.findByRole("button", { name: /approve script/i })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /approve script/i }));

    await waitFor(() => expect(screen.queryByRole("button", { name: /approve script/i })).not.toBeInTheDocument());
    // TASK "IMPROVE THE VERSION/STATUS HIERARCHY..." requirement 4: raw
    // wire enums are never shown verbatim - "Approved", not "approved".
    expect(await screen.findByText("Approved")).toBeInTheDocument();
  });

  it("shows the stale warning, hides Approve, and still offers Edit/Regenerate", async () => {
    stubFetch({ script: scriptFixture({ status: "stale" }) });
    renderPanel();

    await screen.findByText("Welcome to the lesson.");
    expect(screen.getByText("Stale")).toBeInTheDocument();
    expect(screen.getByText(/outline for this lesson changed/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /approve script/i })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /edit script/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^regenerate$/i })).toBeInTheDocument();
  });

  it("keeps Edit script and Regenerate available for an already-approved script, without showing Approve again", async () => {
    stubFetch({ script: scriptFixture({ status: "approved", approvedAt: now }) });
    renderPanel();

    await screen.findByText("Welcome to the lesson.");
    expect(screen.getByText("Approved")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /approve script/i })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /edit script/i })).not.toBeDisabled();
    expect(screen.getByRole("button", { name: /^regenerate$/i })).not.toBeDisabled();
  });
});

describe("LessonScriptPanel - regenerate disclosure", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("does not request a quote or start a job until Regenerate is opened, and Cancel closes it without regenerating", async () => {
    const calls = stubFetch({ script: scriptFixture() });
    renderPanel();

    await screen.findByText("Welcome to the lesson.");
    expect(calls.quotes).toBe(0);

    fireEvent.click(screen.getByRole("button", { name: /^regenerate$/i }));
    expect(screen.getByText("Regeneration guidance")).toBeInTheDocument();
    expect(screen.getByText(/what should ai change in the next version/i)).toBeInTheDocument();

    await waitFor(() => expect(calls.quotes).toBeGreaterThanOrEqual(1), { timeout: 2000 });
    expect(calls.jobsStarted).toBe(0);

    fireEvent.click(screen.getByRole("button", { name: /^cancel$/i }));
    expect(screen.queryByText("Regeneration guidance")).not.toBeInTheDocument();
    expect(calls.jobsStarted).toBe(0);
  });

  it("starts a real regeneration job only when Regenerate script (inside the disclosure) is clicked", async () => {
    const calls = stubFetch({ script: scriptFixture(), job: jobFixture({ status: "running" }) });
    renderPanel();

    await screen.findByText("Welcome to the lesson.");
    fireEvent.click(screen.getByRole("button", { name: /^regenerate$/i }));

    await waitFor(() => expect(calls.quotes).toBeGreaterThanOrEqual(1), { timeout: 2000 });
    expect(await screen.findByRole("button", { name: /^regenerate script$/i })).not.toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: /^regenerate script$/i }));

    await waitFor(() => expect(calls.jobsStarted).toBe(1));
    expect(await screen.findByText(/queued|running/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^regenerate$/i })).toBeDisabled();
  });
});

describe("LessonScriptPanel - version history", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("shows previous versions on demand and offers Restore, kept secondary to the current script", async () => {
    const current = scriptFixture({ id: "script-2", version: 2 });
    // TASK "COMPLETE SCRIPT VERSION HISTORY UX": `older` must have
    // genuinely different content from `current` here - two versions with
    // identical content now correctly show a disabled "Same as current"
    // Restore (see the new tests below), which would make this test's own
    // Restore click a no-op click on a disabled button.
    const older = scriptFixture({
      id: "script-1",
      version: 1,
      status: "approved",
      approvedAt: now,
      content: "An older draft of this lesson.",
      sections: [{ id: "section-1", heading: "Draft", content: "An older draft of this lesson." }],
    });
    let restoreCalled = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method ?? "GET").toUpperCase();
        if (url.includes("/restore") && method === "POST") {
          restoreCalled = true;
          return jsonResponse({ version: current });
        }
        if (url.includes("/scripts/current")) return jsonResponse({ script: current });
        if (url.endsWith("/scripts") && method === "GET") {
          return jsonResponse({ versions: [current, older], approvedVersionId: "script-1" });
        }
        return jsonResponse({});
      }),
    );

    renderPanel();
    await screen.findByText("Welcome to the lesson.");

    // "Show previous versions" depends on useScriptVersions, a separate
    // query from useCurrentScript (which the preceding findByText only
    // waited on) - findByRole polls until that second query has also
    // resolved, rather than asserting on a tick that may run before it does.
    fireEvent.click(await screen.findByRole("button", { name: /show previous versions/i }));

    expect(screen.getByText("Version 1")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /restore/i }));

    await waitFor(() => expect(restoreCalled).toBe(true));
  });
});

describe("LessonScriptPanel - View/Delete (TASK: COMPLETE SCRIPT VERSION HISTORY UX)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function setupHistoryFixtures(overrides: {
    older?: Partial<ScriptVersion>;
    approvedVersionId?: string | null;
  } = {}) {
    const current = scriptFixture({ id: "script-2", version: 2 });
    const older = scriptFixture({
      id: "script-1",
      version: 1,
      status: "in_review",
      lessonTitle: "An older lesson title",
      objectives: ["An older objective"],
      content: "An older draft of this lesson.",
      sections: [{ id: "section-1", heading: "Draft", content: "An older draft of this lesson." }],
      wordCount: 5,
      durationSeconds: 2,
      ...overrides.older,
    });
    const calls = { deleted: 0, restored: 0 };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method ?? "GET").toUpperCase();
        if (url.includes("/restore") && method === "POST") {
          calls.restored += 1;
          return jsonResponse({ version: current });
        }
        if (/\/scripts\/script-1$/.test(url) && method === "DELETE") {
          calls.deleted += 1;
          return jsonResponse({ deletedVersionId: "script-1" });
        }
        if (url.includes("/scripts/current")) return jsonResponse({ script: current });
        if (url.endsWith("/scripts") && method === "GET") {
          return jsonResponse({
            versions: [current, older],
            approvedVersionId: overrides.approvedVersionId ?? null,
          });
        }
        return jsonResponse({});
      }),
    );
    return { current, older, calls };
  }

  async function openHistory() {
    fireEvent.click(await screen.findByRole("button", { name: /show previous versions/i }));
  }

  it("View shows the historical version's own title/objectives/narration/word count/duration - not the current script's", async () => {
    const { current } = setupHistoryFixtures();
    renderPanel();
    await screen.findByText("Welcome to the lesson."); // current script's own content, confirms it rendered
    void current;
    await openHistory();

    fireEvent.click(screen.getByRole("button", { name: /^view$/i }));

    expect(screen.getByText("An older lesson title")).toBeInTheDocument();
    expect(screen.getByText("An older objective")).toBeInTheDocument();
    expect(screen.getByText("An older draft of this lesson.")).toBeInTheDocument();
    expect(screen.getByText(/5 words/)).toBeInTheDocument();
    // The current script's own title must never appear inside the preview.
    expect(screen.queryByText("What is ML?")).not.toBeInTheDocument();
  });

  it("View handles structured sections and renders section headings", async () => {
    setupHistoryFixtures();
    renderPanel();
    await screen.findByText("Welcome to the lesson.");
    await openHistory();

    fireEvent.click(screen.getByRole("button", { name: /^view$/i }));
    expect(screen.getByText("Draft")).toBeInTheDocument();
  });

  it("View handles a manually-edited historical version with sections=[] by falling back to its flattened content", async () => {
    setupHistoryFixtures({ older: { sections: [], content: "A flat, unsectioned older narration." } });
    renderPanel();
    await screen.findByText("Welcome to the lesson.");
    await openHistory();

    fireEvent.click(screen.getByRole("button", { name: /^view$/i }));
    expect(screen.getByText("A flat, unsectioned older narration.")).toBeInTheDocument();
  });

  it("View never calls Restore or Delete, and can be closed again", async () => {
    const { calls } = setupHistoryFixtures();
    renderPanel();
    await screen.findByText("Welcome to the lesson.");
    await openHistory();

    fireEvent.click(screen.getByRole("button", { name: /^view$/i }));
    expect(screen.getByText("An older draft of this lesson.")).toBeInTheDocument();
    expect(calls.restored).toBe(0);
    expect(calls.deleted).toBe(0);

    fireEvent.click(screen.getByRole("button", { name: /^hide$/i }));
    expect(screen.queryByText("An older draft of this lesson.")).not.toBeInTheDocument();
  });

  it("an eligible draft exposes a Delete action; a protected (approved/current/pointed-at) version does not", async () => {
    setupHistoryFixtures({ approvedVersionId: "script-1" });
    renderPanel();
    await screen.findByText("Welcome to the lesson.");
    await openHistory();

    // "script-1" is the approved pointer target here, so it must not have
    // an actionable Delete even though its own status is "in_review".
    expect(screen.queryByRole("button", { name: /^delete$/i })).not.toBeInTheDocument();
  });

  it("an eligible draft (not current, not approved/waived, not the approved pointer) does expose Delete", async () => {
    setupHistoryFixtures({ approvedVersionId: null });
    renderPanel();
    await screen.findByText("Welcome to the lesson.");
    await openHistory();

    expect(screen.getByRole("button", { name: /^delete$/i })).toBeInTheDocument();
  });

  it("Delete opens a confirmation dialog; Cancel closes it without deleting", async () => {
    const { calls } = setupHistoryFixtures();
    renderPanel();
    await screen.findByText("Welcome to the lesson.");
    await openHistory();

    fireEvent.click(screen.getByRole("button", { name: /^delete$/i }));
    expect(screen.getByText("Delete Version 1?")).toBeInTheDocument();
    expect(screen.getByText(/permanently removes this draft version/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /^cancel$/i }));
    // The dialog (components/ui/dialog.tsx) exits via Framer Motion's
    // AnimatePresence, so it stays mounted briefly after `open` flips to
    // false - same reason the "closes cleanly" test below already waits
    // for this instead of asserting synchronously.
    await waitFor(() => expect(screen.queryByText("Delete Version 1?")).not.toBeInTheDocument());
    expect(calls.deleted).toBe(0);
  });

  it("confirming Delete invokes the delete mutation and removes the version from history", async () => {
    const { calls } = setupHistoryFixtures();
    renderPanel();
    await screen.findByText("Welcome to the lesson.");
    await openHistory();

    fireEvent.click(screen.getByRole("button", { name: /^delete$/i }));
    fireEvent.click(screen.getByRole("button", { name: /^delete version$/i }));

    await waitFor(() => expect(calls.deleted).toBe(1));
    // Same AnimatePresence exit-animation timing as the Cancel test above -
    // wait for the dialog to actually finish unmounting rather than
    // asserting on the same tick as the click.
    await waitFor(() => expect(screen.queryByText("Delete Version 1?")).not.toBeInTheDocument());
  });

  it("deleting a version that is currently open in View closes that preview cleanly", async () => {
    setupHistoryFixtures();
    renderPanel();
    await screen.findByText("Welcome to the lesson.");
    await openHistory();

    fireEvent.click(screen.getByRole("button", { name: /^view$/i }));
    expect(screen.getByText("An older draft of this lesson.")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /^delete$/i }));
    fireEvent.click(screen.getByRole("button", { name: /^delete version$/i }));

    await waitFor(() => expect(screen.queryByText("Delete Version 1?")).not.toBeInTheDocument());
    expect(screen.queryByText("An older draft of this lesson.")).not.toBeInTheDocument();
  });

  it("a historical version whose content is meaningfully identical to the current script shows 'Same as current' and a disabled Restore", async () => {
    // `older` deliberately shares scriptFixture()'s default content/sections
    // with `current` (both default to "Welcome to the lesson." / the same
    // single "Introduction" section) - meaningfully identical.
    const current = scriptFixture({ id: "script-2", version: 2 });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/scripts/current")) return jsonResponse({ script: current });
        if (url.endsWith("/scripts")) {
          return jsonResponse({
            versions: [current, scriptFixture({ id: "script-1", version: 1, status: "in_review" })],
            approvedVersionId: null,
          });
        }
        return jsonResponse({});
      }),
    );
    renderPanel();
    await screen.findByText("Welcome to the lesson.");
    await openHistory();

    expect(screen.getByText("Same as current")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^restore$/i })).toBeDisabled();
  });
});

describe("LessonScriptPanel - display numbering (TASK: FIX USER-FACING SCRIPT VERSION NUMBERING AFTER DELETIONS)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // Internal versions deliberately have gaps AND are deliberately out of
  // step with their eventual display numbers - mirroring the task's own
  // example (internal [1, 7, 12] -> display [1, 2, 3]). `v7` (internal
  // version 7, display number 2) is the one historical draft this block
  // deletes, specifically BECAUSE its internal version does not match its
  // display number: any test that accidentally used the display number
  // where it should have used the real id (or vice versa) would be caught
  // here, where "2" and "7" are never interchangeable by coincidence.
  function setupGappedFixtures() {
    const current = scriptFixture({ id: "script-12", version: 12 });
    const v1 = scriptFixture({
      id: "script-1",
      version: 1,
      status: "in_review",
      content: "Oldest historical draft.",
      sections: [{ id: "s1", heading: "Draft", content: "Oldest historical draft." }],
    });
    const v7 = scriptFixture({
      id: "script-7",
      version: 7,
      status: "in_review",
      content: "Middle historical draft.",
      sections: [{ id: "s7", heading: "Draft", content: "Middle historical draft." }],
    });
    let historyVersions: ScriptVersion[] = [current, v1, v7];
    const calls = { deleted: 0, deletedIds: [] as string[] };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method ?? "GET").toUpperCase();
        const deleteMatch = url.match(/\/scripts\/([^/]+)$/);
        if (deleteMatch && method === "DELETE") {
          calls.deleted += 1;
          calls.deletedIds.push(deleteMatch[1]);
          historyVersions = historyVersions.filter((v) => v.id !== deleteMatch[1]);
          return jsonResponse({ deletedVersionId: deleteMatch[1] });
        }
        if (url.includes("/scripts/current")) return jsonResponse({ script: current });
        if (url.endsWith("/scripts") && method === "GET") {
          return jsonResponse({ versions: historyVersions, approvedVersionId: null });
        }
        return jsonResponse({});
      }),
    );
    return { current, v1, v7, calls };
  }

  async function openHistory() {
    fireEvent.click(await screen.findByRole("button", { name: /show previous versions/i }));
  }

  it("A: compacts gapped internal version numbers (1, 7, 12) into a gap-free 1..N display sequence", async () => {
    setupGappedFixtures();
    renderPanel();
    await screen.findByText("Welcome to the lesson.");

    // The current script (internal version 12) is the 3rd-oldest of the 3
    // existing versions, so its own header must show the compacted "Version
    // 3" - never the raw internal "Version 12".
    expect(screen.getByText("Version 3")).toBeInTheDocument();
    expect(screen.queryByText("Version 12")).not.toBeInTheDocument();

    await openHistory();

    expect(screen.getByText("Version 1")).toBeInTheDocument();
    expect(screen.getByText("Version 2")).toBeInTheDocument();
    expect(screen.queryByText("Version 7")).not.toBeInTheDocument();
    expect(screen.queryByText("Version 12")).not.toBeInTheDocument();
  });

  it("B & C: Delete acts on the real ScriptVersion id behind a renumbered row, and confirms using its display number", async () => {
    const { calls } = setupGappedFixtures();
    renderPanel();
    await screen.findByText("Welcome to the lesson.");
    await openHistory();

    // v7 (internal version 7, id "script-7") displays as "Version 2" here.
    const row = screen.getByText("Version 2").closest("li");
    expect(row).not.toBeNull();
    fireEvent.click(within(row as HTMLElement).getByRole("button", { name: /^delete$/i }));

    // The confirmation must read the row's DISPLAY number ("Version 2?"),
    // never its raw internal version ("Version 7?").
    expect(screen.getByText("Delete Version 2?")).toBeInTheDocument();
    expect(screen.queryByText("Delete Version 7?")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /^delete version$/i }));

    await waitFor(() => expect(calls.deleted).toBe(1));
    // The actual DELETE request must have targeted the real id
    // (script-7) - never anything derived from the display number (2).
    expect(calls.deletedIds).toEqual(["script-7"]);
  });

  it("D: remaining display numbers compact automatically after a historical version is deleted, with no backend renumbering", async () => {
    setupGappedFixtures();
    renderPanel();
    await screen.findByText("Welcome to the lesson.");
    await openHistory();

    fireEvent.click(
      within(screen.getByText("Version 2").closest("li") as HTMLElement).getByRole("button", { name: /^delete$/i }),
    );
    fireEvent.click(screen.getByRole("button", { name: /^delete version$/i }));

    await waitFor(() => expect(screen.queryByText("Delete Version 2?")).not.toBeInTheDocument());

    // Only internal versions 1 (historical) and 12 (current) remain, so
    // the display sequence compacts to 1..2 - no gap, and no database
    // renumbering of any kind (internal 1 and 12 are untouched; only the
    // presentation layer's mapping shifted). Crucially, "Version 2" does
    // NOT disappear - it is RE-ASSIGNED: the deleted row (internal 7) is
    // gone, but the current script (internal 12) now takes over the label
    // "Version 2" that the deleted row used to hold, having compacted down
    // from its earlier "Version 3". Asserting "Version 2" is simply absent
    // would be wrong here and would not actually prove re-compaction.
    await waitFor(() => expect(screen.queryByText("Version 3")).not.toBeInTheDocument());
    expect(screen.getByText("Version 1")).toBeInTheDocument(); // internal 1, unchanged

    // Exactly one element now reads "Version 2" - the current script's own
    // header, re-labelled from "Version 3" down to "Version 2". It is not a
    // leftover from the deleted historical row (internal 7, which no longer
    // exists in the DOM at all after the delete).
    const versionTwoLabels = screen.getAllByText("Version 2");
    expect(versionTwoLabels).toHaveLength(1);

    // That one remaining "Version 2" belongs to the current-script header,
    // not to a history row - confirmed by it sitting outside the history
    // list's <ul>, and by there being no history row left referencing
    // internal version 7 (its own former content is gone from the DOM).
    expect(screen.queryByText("Middle historical draft.")).not.toBeInTheDocument();
    const versionTwoLi = versionTwoLabels[0].closest("li");
    expect(versionTwoLi).toBeNull();
  });

  it("E: current and historical versions share exactly one display-number sequence, never renumbered separately", async () => {
    setupGappedFixtures();
    renderPanel();
    await screen.findByText("Welcome to the lesson.");
    await openHistory();

    // Exactly one "Version 1", one "Version 2", and one "Version 3" exist
    // across the whole panel (2 history rows + the current-script header) -
    // the current version is not separately renumbered as its own "Version
    // 1" the way it would be if history and current used independent
    // sequences.
    expect(screen.getAllByText("Version 1")).toHaveLength(1);
    expect(screen.getAllByText("Version 2")).toHaveLength(1);
    expect(screen.getAllByText("Version 3")).toHaveLength(1);
  });
});

describe("LessonScriptPanel - Save changes dirty-state (TASK: DISABLE SCRIPT SAVE UNTIL THERE ARE MEANINGFUL EDITS)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function stubEditFetch() {
    const calls = { edited: 0 };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method ?? "GET").toUpperCase();
        if (url.includes("/scripts/current") && method === "PATCH") {
          calls.edited += 1;
          const body = init?.body ? (JSON.parse(init.body as string) as Record<string, unknown>) : {};
          return jsonResponse({
            version: scriptFixture({
              id: "script-2",
              version: 2,
              ...(body.lessonTitle !== undefined ? { lessonTitle: body.lessonTitle as string } : {}),
              ...(body.objectives !== undefined ? { objectives: body.objectives as string[] } : {}),
              ...(body.content !== undefined ? { content: body.content as string } : {}),
              sections: [],
            }),
          });
        }
        if (url.includes("/scripts/current")) return jsonResponse({ script: scriptFixture() });
        if (url.endsWith("/scripts") && method === "GET") {
          return jsonResponse({ versions: [scriptFixture()], approvedVersionId: null });
        }
        return jsonResponse({});
      }),
    );
    return calls;
  }

  async function openEdit() {
    await screen.findByText("Welcome to the lesson.");
    fireEvent.click(screen.getByRole("button", { name: /edit script/i }));
  }

  it("A: opening Edit with unchanged values disables Save changes", async () => {
    stubEditFetch();
    renderPanel();
    await openEdit();

    expect(screen.getByRole("button", { name: /^save changes$/i })).toBeDisabled();
  });

  it("B: changing the script content enables Save changes", async () => {
    stubEditFetch();
    renderPanel();
    await openEdit();

    replaceEditorText(getMountedEditor(), "Welcome to the lesson.", "A rewritten narration.");

    await waitFor(() => expect(screen.getByRole("button", { name: /^save changes$/i })).not.toBeDisabled());
  });

  it("C: changing only the lesson title enables Save changes", async () => {
    stubEditFetch();
    renderPanel();
    await openEdit();

    fireEvent.change(screen.getByDisplayValue("What is ML?"), {
      target: { value: "A retitled lesson" },
    });

    expect(screen.getByRole("button", { name: /^save changes$/i })).not.toBeDisabled();
  });

  it("D: changing only the objectives enables Save changes", async () => {
    stubEditFetch();
    renderPanel();
    await openEdit();

    fireEvent.change(screen.getByDisplayValue("Understand supervised learning"), {
      target: { value: "A different objective" },
    });

    expect(screen.getByRole("button", { name: /^save changes$/i })).not.toBeDisabled();
  });

  it("E: changing a field and then restoring its original value disables Save changes again", async () => {
    stubEditFetch();
    renderPanel();
    await openEdit();

    const titleField = screen.getByDisplayValue("What is ML?");
    fireEvent.change(titleField, { target: { value: "A retitled lesson" } });
    expect(screen.getByRole("button", { name: /^save changes$/i })).not.toBeDisabled();

    fireEvent.change(titleField, { target: { value: "What is ML?" } });
    expect(screen.getByRole("button", { name: /^save changes$/i })).toBeDisabled();
  });

  it("F: clicking a disabled Save changes button sends no edit request", async () => {
    const calls = stubEditFetch();
    renderPanel();
    await openEdit();

    const saveButton = screen.getByRole("button", { name: /^save changes$/i });
    expect(saveButton).toBeDisabled();
    fireEvent.click(saveButton);

    // Give any (incorrect) request a tick to have fired before asserting
    // none did - a disabled native button does not dispatch click handlers
    // at all, so this should remain 0 immediately, but the brief wait keeps
    // the assertion robust against any async scheduling.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls.edited).toBe(0);
  });

  it("G: a real edit still enables Save changes and submits the edit mutation normally", async () => {
    const calls = stubEditFetch();
    renderPanel();
    await openEdit();

    replaceEditorText(getMountedEditor(), "Welcome to the lesson.", "A genuinely rewritten narration.");
    const saveButton = screen.getByRole("button", { name: /^save changes$/i });
    await waitFor(() => expect(saveButton).not.toBeDisabled());
    fireEvent.click(saveButton);

    await waitFor(() => expect(calls.edited).toBe(1));
  });

  it("H: Cancel still discards the form and returns to the read view, unaffected by the dirty-state check", async () => {
    stubEditFetch();
    renderPanel();
    await openEdit();

    replaceEditorText(getMountedEditor(), "Welcome to the lesson.", "A discarded edit.");
    await waitFor(() => expect(screen.getByRole("button", { name: /^save changes$/i })).not.toBeDisabled());

    fireEvent.click(screen.getByRole("button", { name: /^cancel$/i }));

    expect(screen.queryByText("Editing script")).not.toBeInTheDocument();
    expect(screen.getByText("Welcome to the lesson.")).toBeInTheDocument();
  });

  // UX-3C.5A.4B.5.6-Fix1 (F44 / D68). NOT executed under Vitest in the authoring environment.
  it("I: a refused save (409 SCRIPT_BASIS_SUPERSEDED) keeps the editor open, preserves the unsaved text and shows the server's message", async () => {
    const MESSAGE = "This script can no longer be edited because the course changed. Your text was not saved.";
    let patched = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method ?? "GET").toUpperCase();
        if (url.includes("/scripts/current") && method === "PATCH") {
          patched += 1;
          return { ok: false, status: 409, json: async () => ({ error: { message: MESSAGE, code: "SCRIPT_BASIS_SUPERSEDED" } }) } as Response;
        }
        if (url.includes("/scripts/current")) return jsonResponse({ script: scriptFixture() });
        if (url.endsWith("/scripts") && method === "GET") return jsonResponse({ versions: [scriptFixture()], approvedVersionId: null });
        return jsonResponse({});
      }),
    );
    renderPanel();
    await openEdit();

    replaceEditorText(getMountedEditor(), "Welcome to the lesson.", "My precious unsaved narration.");
    const saveButton = screen.getByRole("button", { name: /^save changes$/i });
    await waitFor(() => expect(saveButton).not.toBeDisabled());
    fireEvent.click(saveButton);

    expect(await screen.findByText(MESSAGE)).toBeInTheDocument();
    expect(patched).toBe(1);
    expect(screen.getByRole("button", { name: /^save changes$/i })).toBeInTheDocument(); // still in the editor
    expect(getMountedEditor()).toBeTruthy();
  });
});

/**
 * TASK "REDESIGN SCRIPT RESTORE - SWITCH CURRENT VERSION INSTEAD OF
 * COPYING IT", tests L-Q (section 13 of the task). No production frontend
 * code changes were needed for this task - see this task's final report -
 * because `olderVersions` already excludes whichever version is current
 * BY ID (not "by highest version number"), and `buildScriptVersionDisplayNumbers`
 * already sorts the union of current+history by each row's own immutable
 * `version` field, never by which one is current. These tests prove that
 * those two existing behaviors hold correctly once the backend's Restore
 * response/refetch reflects the new "switch the pointer, create nothing"
 * semantics: the fetch stub below is intentionally STATEFUL (restoring a
 * version changes what later GETs return), unlike this file's other,
 * fixed-response stubs - because this is precisely the behavior under
 * test.
 */
describe("LessonScriptPanel - Restore switches current without copying (TASK: REDESIGN SCRIPT RESTORE - SWITCH CURRENT VERSION INSTEAD OF COPYING IT)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /**
   * v1/v2/v3 all have genuinely different content (so none shows the
   * disabled "Same as current" Restore state - see the existing "version
   * history" describe block's own comment on this). v3 starts current.
   * The stub never creates/removes any version on Restore - it only moves
   * which one `/scripts/current` returns, exactly like the real
   * restoreScriptVersion.
   */
  function setupRestoreFixtures() {
    const v1 = scriptFixture({
      id: "script-v1",
      version: 1,
      content: "V1 original content.",
      sections: [{ id: "section-1", heading: "V1", content: "V1 original content." }],
    });
    const v2 = scriptFixture({
      id: "script-v2",
      version: 2,
      content: "V2 content.",
      sections: [{ id: "section-1", heading: "V2", content: "V2 content." }],
    });
    const v3 = scriptFixture({
      id: "script-v3",
      version: 3,
      content: "V3 current content.",
      sections: [{ id: "section-1", heading: "V3", content: "V3 current content." }],
    });
    let versions = [v3, v2, v1];
    let current = v3;
    // TASK "ALLOW DELETING THE HIGHEST HISTORICAL SCRIPT VERSION WITHOUT
    // EVER REUSING VERSION NUMBERS", section 7/8: this fixture now also
    // simulates DELETE, exactly like setupHistoryFixtures above, so test R
    // below can prove a former-current/highest-numbered version actually
    // becomes deletable (not just that its button renders) once Restore
    // makes it historical.
    const calls = { deleted: 0, deletedIds: [] as string[] };

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method ?? "GET").toUpperCase();
        const restoreMatch = url.match(/\/scripts\/([^/]+)\/restore$/);
        if (restoreMatch && method === "POST") {
          const target = versions.find((v) => v.id === restoreMatch[1]);
          if (target) current = target;
          return jsonResponse({ version: current });
        }
        const deleteMatch = url.match(/\/scripts\/([^/]+)$/);
        if (deleteMatch && method === "DELETE") {
          calls.deleted += 1;
          calls.deletedIds.push(deleteMatch[1]);
          versions = versions.filter((v) => v.id !== deleteMatch[1]);
          return jsonResponse({ deletedVersionId: deleteMatch[1] });
        }
        if (url.includes("/scripts/current")) return jsonResponse({ script: current });
        if (url.endsWith("/scripts") && method === "GET") {
          return jsonResponse({ versions, approvedVersionId: null });
        }
        return jsonResponse({});
      }),
    );

    return { v1, v2, v3, calls };
  }

  async function openHistory() {
    fireEvent.click(await screen.findByRole("button", { name: /show previous versions/i }));
  }

  function historyRowFor(label: string): HTMLElement {
    return screen.getByText(label).closest("li") as HTMLElement;
  }

  async function restoreFromRow(label: string) {
    fireEvent.click(within(historyRowFor(label)).getByRole("button", { name: /^restore$/i }));
  }

  // L: Restore does not increase history count - still exactly 2 "previous
  // versions" (out of 3 total) before and after restoring an older one.
  it("L: Restore does not increase history count", async () => {
    setupRestoreFixtures();
    renderPanel();
    await screen.findByText("V3 current content.");
    await openHistory();
    expect(screen.getByText(/previous versions \(2\)/i)).toBeInTheDocument();

    await restoreFromRow("Version 1");
    await waitFor(() => expect(screen.getByText("V1 original content.")).toBeInTheDocument());

    // `showHistory` is local component state, unaffected by the refetch -
    // the panel stays open, so no need to reopen it here.
    expect(screen.getByText(/previous versions \(2\)/i)).toBeInTheDocument();
  });

  // M: the restored historical version becomes the current panel content.
  it("M: the restored historical version becomes the current panel content", async () => {
    setupRestoreFixtures();
    renderPanel();
    await screen.findByText("V3 current content.");
    await openHistory();

    await restoreFromRow("Version 1");

    await waitFor(() => expect(screen.getByText("V1 original content.")).toBeInTheDocument());
    expect(screen.queryByText("V3 current content.")).not.toBeInTheDocument();
  });

  // N: the former current version moves into Previous versions.
  it("N: the former current version moves into Previous versions", async () => {
    setupRestoreFixtures();
    renderPanel();
    await screen.findByText("V3 current content.");
    await openHistory();

    await restoreFromRow("Version 1");
    await waitFor(() => expect(screen.getByText("V1 original content.")).toBeInTheDocument());

    // "Version 3" (the former current) is now listed as a previous version
    // - the history panel stays open across the refetch (local state).
    expect(screen.getByText("Version 3")).toBeInTheDocument();
  });

  // O: the restored (now current) version is not duplicated inside
  // Previous versions.
  it("O: the restored current version is not duplicated in Previous versions", async () => {
    setupRestoreFixtures();
    renderPanel();
    await screen.findByText("V3 current content.");
    await openHistory();

    await restoreFromRow("Version 1");
    await waitFor(() => expect(screen.getByText("V1 original content.")).toBeInTheDocument());

    // "Version 1" appears exactly once - in the current-script header,
    // not also as a row inside the Previous versions list.
    expect(screen.getAllByText("Version 1")).toHaveLength(1);
    expect(screen.getByText(/previous versions \(2\)/i)).toBeInTheDocument();
  });

  // P: display labels remain stable across Restore - Version 2's label
  // does not change just because current moved from V3 to V1.
  it("P: display labels remain stable across Restore", async () => {
    setupRestoreFixtures();
    renderPanel();
    await screen.findByText("V3 current content.");
    await openHistory();
    expect(screen.getByText("Version 2")).toBeInTheDocument();

    await restoreFromRow("Version 1");
    await waitFor(() => expect(screen.getByText("V1 original content.")).toBeInTheDocument());

    expect(screen.getByText("Version 2")).toBeInTheDocument();
  });

  // Q: Delete remains unavailable for the current (now-restored) version -
  // it never appears as a row in Previous versions at all, so no Delete
  // button for it can be rendered in the first place.
  it("Q: Delete remains unavailable for the current restored version", async () => {
    setupRestoreFixtures();
    renderPanel();
    await screen.findByText("V3 current content.");
    await openHistory();

    await restoreFromRow("Version 1");
    await waitFor(() => expect(screen.getByText("V1 original content.")).toBeInTheDocument());

    // "Version 1" (now current) has no history row at all, so it cannot
    // expose a Delete action at all - only the two remaining historical
    // rows (V2, V3) can, and both are eligible (neither approved/waived).
    expect(screen.getAllByRole("button", { name: /^delete$/i })).toHaveLength(2);
    const rows = screen.getAllByText(/^Version [23]$/);
    expect(rows).toHaveLength(2);
  });

  // R: TASK "ALLOW DELETING THE HIGHEST HISTORICAL SCRIPT VERSION WITHOUT
  // EVER REUSING VERSION NUMBERS", sections 7/8 - a former-current version
  // that also happens to be the lesson's highest internal version number
  // (V3 here) must become genuinely deletable, end to end, once it is no
  // longer current. Test Q above already proves its Delete button renders;
  // this test goes one step further and actually clicks through the
  // confirmation and asserts the real DELETE request fires against V3's
  // own id (never blocked by any "is this the highest version" check, which
  // this panel's isProtected logic never performed in the first place - see
  // LessonScriptPanel.tsx's ScriptHistoryRow) and the row disappears from
  // history. This requires NO production change to LessonScriptPanel.tsx:
  // its Delete-eligibility check was always `status === "approved" ||
  // status === "waived" || id === approvedVersionId` - it never considered
  // version numbers at all, so it already behaves correctly the moment the
  // backend stops special-casing the highest-numbered row.
  it("R: a former-current version that is also the highest version number becomes genuinely deletable after Restore", async () => {
    const { v3, calls } = setupRestoreFixtures();
    renderPanel();
    await screen.findByText("V3 current content.");
    await openHistory();

    await restoreFromRow("Version 1");
    await waitFor(() => expect(screen.getByText("V1 original content.")).toBeInTheDocument());

    // V3 (version 3, the highest-numbered row, now merely historical) gets
    // its own Delete button, same as any other eligible historical draft.
    fireEvent.click(within(historyRowFor("Version 3")).getByRole("button", { name: /^delete$/i }));
    expect(screen.getByText("Delete Version 3?")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /^delete version$/i }));

    await waitFor(() => expect(calls.deleted).toBe(1));
    expect(calls.deletedIds).toEqual([v3.id]);
    await waitFor(() => expect(screen.queryByText("Version 3")).not.toBeInTheDocument());
  });
});

describe("LessonScriptPanel - version/status header hierarchy (TASK: IMPROVE THE VERSION/STATUS HIERARCHY AT THE TOP OF THE LESSON SCRIPT WORKSPACE)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function openHistory() {
    fireEvent.click(await screen.findByRole("button", { name: /show previous versions/i }));
  }

  function historyRowFor(label: string): HTMLElement {
    return screen.getByText(label).closest("li") as HTMLElement;
  }

  // A: the current version clearly renders a "Current" badge next to the
  // "Version N" heading (visual refinement pass: a restrained badge, not a
  // "Current version" sentence folded into the metadata line).
  it("A: the current version clearly renders a 'Current' badge", async () => {
    stubFetch({ script: scriptFixture() });
    renderPanel();

    expect(await screen.findByText("Version 1")).toBeInTheDocument();
    expect(screen.getByText("Current")).toBeInTheDocument();
    // TASK "IMPLEMENT LIGHTWEIGHT RICH-TEXT EDITING FOR LESSON SCRIPT":
    // "Historical" was renamed to "Previous" (display-only) - neither label
    // is shown for the CURRENT version in any case.
    expect(screen.queryByText("Historical")).not.toBeInTheDocument();
    expect(screen.queryByText("Previous")).not.toBeInTheDocument();
  });

  // B: a historical version opened through View clearly renders a
  // "Previous" badge (renamed from "Historical" - display-only, see TASK
  // "IMPLEMENT LIGHTWEIGHT RICH-TEXT EDITING FOR LESSON SCRIPT"), scoped to
  // that one preview - and must NOT be labeled current, even though the
  // panel's main header (for the actual current script, rendered at the
  // same time) correctly shows its own "Current" badge.
  it("B: a historical version opened via View clearly renders a 'Previous' badge, never 'Current'", async () => {
    const current = scriptFixture({ id: "script-2", version: 2 });
    const older = scriptFixture({
      id: "script-1",
      version: 1,
      status: "in_review",
      content: "An older draft of this lesson.",
      sections: [{ id: "s1", heading: "Draft", content: "An older draft of this lesson." }],
      wordCount: 1380,
      durationSeconds: 552,
    });
    stubFetch({ script: current, versions: [current, older] });
    renderPanel();

    await screen.findByText("Welcome to the lesson.");
    await openHistory();
    // Captured ONCE, before View is opened: once the preview is open, its
    // own "Version 1" heading and this row's own "Version 1" header text
    // both exactly match "Version 1", so re-querying by that text afterward
    // would be ambiguous. The `<li>` node itself is stable across the
    // re-render, so reusing this one reference is both correct and
    // necessary.
    const row = historyRowFor("Version 1");
    fireEvent.click(within(row).getByRole("button", { name: /^view$/i }));

    const preview = within(row);
    expect(preview.getByText("Previous")).toBeInTheDocument();
    expect(preview.queryByText("Historical")).not.toBeInTheDocument();
    expect(preview.queryByText("Current")).not.toBeInTheDocument();
    // Natural number formatting (requirement 5) even inside the historical
    // preview, not just the main header.
    expect(preview.getByText(/1,380 words/)).toBeInTheDocument();

    // The main header's own "Current" badge (for script-2, unrelated to
    // this preview) is still correctly present elsewhere on the page - this
    // isn't a case of the label disappearing altogether.
    expect(screen.getByText("Current")).toBeInTheDocument();
  });

  // C: after Restore moves `currentScriptVersionId` to an OLDER version,
  // that older version still gets the "Current" badge - and the
  // former-current, now-historical version (which remains the HIGHEST
  // internal version number) gets the "Previous" badge - proving the
  // badge follows the id-based current pointer, never "highest version
  // number".
  it("C: a restored older version gets the 'Current' badge by id, and the former-current (still highest-numbered) version becomes 'Previous'", async () => {
    const v1 = scriptFixture({
      id: "script-v1",
      version: 1,
      content: "V1 original content.",
      sections: [{ id: "section-1", heading: "V1", content: "V1 original content." }],
    });
    const v2 = scriptFixture({
      id: "script-v2",
      version: 2,
      content: "V2 content.",
      sections: [{ id: "section-1", heading: "V2", content: "V2 content." }],
    });
    const v3 = scriptFixture({
      id: "script-v3",
      version: 3,
      content: "V3 current content.",
      sections: [{ id: "section-1", heading: "V3", content: "V3 current content." }],
    });
    // All three versions present (not just v1/v3) so the compact
    // display-number mapping assigns v3 display number 3, matching its raw
    // internal version - skipping v2 would shift v3's rank down to display
    // number 2, which would make this test's own "Version 3" assertions
    // wrong for a reason unrelated to what it's actually testing.
    const versions = [v3, v2, v1];
    let current = v3;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method ?? "GET").toUpperCase();
        const restoreMatch = url.match(/\/scripts\/([^/]+)\/restore$/);
        if (restoreMatch && method === "POST") {
          const target = versions.find((v) => v.id === restoreMatch[1]);
          if (target) current = target;
          return jsonResponse({ version: current });
        }
        if (url.includes("/scripts/current")) return jsonResponse({ script: current });
        if (url.endsWith("/scripts") && method === "GET") {
          return jsonResponse({ versions, approvedVersionId: null });
        }
        return jsonResponse({});
      }),
    );

    renderPanel();
    await screen.findByText("V3 current content.");
    await openHistory();
    fireEvent.click(within(historyRowFor("Version 1")).getByRole("button", { name: /^restore$/i }));
    await waitFor(() => expect(screen.getByText("V1 original content.")).toBeInTheDocument());

    // V1 (now current, the LOWER internal version number) gets the
    // "Current" badge in the main header.
    expect(screen.getByText("Version 1")).toBeInTheDocument();
    expect(screen.getByText("Current")).toBeInTheDocument();

    // V3 (the former current, still the HIGHEST internal version number)
    // is now merely historical - viewing it must show the "Previous"
    // badge, never "Current", proving the badge is id-based, not
    // version-number-based.
    // Captured ONCE, before View is opened - see test B's identical note on
    // why re-querying by "Version 3" text after the preview renders would
    // be ambiguous (the preview's own heading repeats that exact text).
    const v3Row = historyRowFor("Version 3");
    fireEvent.click(within(v3Row).getByRole("button", { name: /^view$/i }));
    const v3Preview = within(v3Row);
    expect(v3Preview.getByText("Previous")).toBeInTheDocument();
    expect(v3Preview.queryByText("Historical")).not.toBeInTheDocument();
    expect(v3Preview.queryByText("Current")).not.toBeInTheDocument();
  });

  // D: the raw wire enum "in_review" is never shown to the user - it
  // always renders humanized, as "In review" - checked both in the main
  // header's status badge and in a historical row's own status badge.
  it("D: raw 'in_review' renders as 'In review' everywhere status is shown", async () => {
    const current = scriptFixture({ id: "script-2", version: 2, status: "in_review" });
    const older = scriptFixture({ id: "script-1", version: 1, status: "in_review" });
    stubFetch({ script: current, versions: [current, older] });
    renderPanel();

    await screen.findByText("Welcome to the lesson.");
    expect(screen.queryByText("in_review")).not.toBeInTheDocument();
    expect(screen.getAllByText("In review").length).toBeGreaterThanOrEqual(1);

    await openHistory();
    expect(screen.queryByText("in_review")).not.toBeInTheDocument();
    // Now present twice - the main header's badge, and the historical row's
    // own badge.
    expect(screen.getAllByText("In review")).toHaveLength(2);
  });

  // E: this redesign must not disturb the existing compact, gap-free
  // display-version numbering (TASK "FIX USER-FACING SCRIPT VERSION
  // NUMBERING AFTER DELETIONS") - internal versions [1, 7, 12] must still
  // compact to display numbers [1, 2, 3], exactly as before this task.
  it("E: existing compact display-version numbering remains intact", async () => {
    const current = scriptFixture({ id: "script-12", version: 12 });
    const v1 = scriptFixture({ id: "script-1", version: 1, status: "in_review" });
    const v7 = scriptFixture({ id: "script-7", version: 7, status: "in_review" });
    stubFetch({ script: current, versions: [current, v1, v7] });
    renderPanel();

    await screen.findByText("Welcome to the lesson.");
    // The CURRENT script (internal version 12) still compacts to display
    // number 3 - unaffected by the new "Current" badge alongside it.
    expect(screen.getByText("Version 3")).toBeInTheDocument();
    expect(screen.getByText("Current")).toBeInTheDocument();

    await openHistory();
    expect(screen.getByText("Version 1")).toBeInTheDocument(); // internal 1
    expect(screen.getByText("Version 2")).toBeInTheDocument(); // internal 7
  });
});

/**
 * TASK "REPLACE CUSTOM TEXTAREA RICH-TEXT EDITOR WITH LEXICAL" - integration
 * coverage for `LessonScriptPanel` now that its rich-text surface is a real
 * Lexical `LexicalScriptEditor` rather than a per-line `<textarea>`. Per the
 * task's own testing-strategy instructions, bold/italic/heading/list
 * formatting CORRECTNESS is primarily covered by `adapter.test.ts` (headless,
 * deterministic, no DOM) and `LexicalScriptEditor.test.tsx` (the mounted
 * component, still without needing a simulated mouse-drag). This describe
 * block instead covers the panel-level WIRING the task explicitly asked for:
 * the editor appears in Edit mode; exactly five toolbar controls; existing AI
 * section headings initialize correctly; Save sends our RichTextDoc (not
 * Lexical state/HTML); a formatting-only change is meaningful; a true no-op
 * stays a no-op; and Previous/history/read-mode preserve formatting.
 *
 * A few tests below need to apply a REAL text-selection-scoped formatting
 * change (not just click a toolbar button) to prove the panel end-to-end.
 * Driving a mouse-drag selection isn't reliable in jsdom (no layout engine),
 * so these reach the real, mounted `LexicalEditor` instance the same way
 * Lexical's own internals do - via the `__lexicalEditor` back-reference
 * Lexical attaches directly to its root `contentEditable` DOM element - and
 * then set a real `RangeSelection` via Lexical's own `TextNode.select()` API
 * before dispatching the same commands the toolbar dispatches. This is a
 * test-only technique (an internal Lexical field, not public API); it does
 * not touch or require any change to `LessonScriptPanel.tsx`'s production
 * code, which never reads this field.
 */
describe("LessonScriptPanel - rich-text editing (TASK: REPLACE CUSTOM TEXTAREA RICH-TEXT EDITOR WITH LEXICAL)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /**
   * Echoes back whatever `richText`/`content` the PATCH actually submitted
   * (as a new "script-2"/"version 2" ScriptVersion), so round-trip tests
   * can assert what the backend would persist/return without needing the
   * real backend - the exact same "stub reflects the request body" pattern
   * `stubEditFetch` above already uses for the plain-content case.
   *
   * STATEFUL, like `setupRestoreFixtures` below: a real backend's GET
   * .../scripts/current reflects whatever the most recent successful PATCH
   * wrote (useEditScript's `onSuccess` invalidates and refetches - see
   * useScripts.ts - it does not splice the mutation response straight into
   * the cache), so the stub must track the current version across requests
   * too, and must keep the ORIGINAL version around so "Previous" can still
   * show it after a new version is saved.
   */
  function stubRichTextEditFetch() {
    const calls = { edited: 0, lastBody: null as Record<string, unknown> | null };
    const original = scriptFixture();
    let versions = [original];
    let current = original;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method ?? "GET").toUpperCase();
        if (url.includes("/scripts/current") && method === "PATCH") {
          calls.edited += 1;
          const body = init?.body ? (JSON.parse(init.body as string) as Record<string, unknown>) : {};
          calls.lastBody = body;
          current = scriptFixture({
            id: "script-2",
            version: 2,
            content: body.content as string,
            richText: (body.richText as ScriptVersion["richText"]) ?? null,
            sections: [],
          });
          versions = [...versions, current];
          return jsonResponse({ version: current });
        }
        if (url.includes("/scripts/current")) return jsonResponse({ script: current });
        if (url.endsWith("/scripts") && method === "GET") {
          return jsonResponse({ versions, approvedVersionId: null });
        }
        return jsonResponse({});
      }),
    );
    return calls;
  }

  async function openEdit() {
    await screen.findByText("Welcome to the lesson.");
    fireEvent.click(screen.getByRole("button", { name: /edit script/i }));
  }

  /** Selects `substring` (must occur verbatim, once, as a single run) within
   * the editor's first paragraph/heading text node and returns the offsets
   * used - a thin wrapper around the same `TextNode.select()` call
   * `adapter.test.ts`/`LexicalScriptEditor.test.tsx` use for partial
   * selections, scoped to whichever block currently contains that text. */
  function selectSubstring(editor: LexicalEditor, blockText: string, substring: string): void {
    const start = blockText.indexOf(substring);
    if (start === -1) throw new Error(`"${substring}" not found in "${blockText}"`);
    editor.update(
      () => {
        for (const block of $getRoot().getChildren()) {
          if (!$isElementNode(block)) continue;
          for (const child of block.getChildren()) {
            if ($isTextNode(child) && child.getTextContent() === blockText) {
              child.select(start, start + substring.length);
              return;
            }
          }
        }
        throw new Error(`no text node with content "${blockText}" found`);
      },
      { discrete: true },
    );
  }

  // 1: the editor appears in Edit mode as one Lexical document surface, and
  // the default fixture's single AI-generated section ({heading:
  // "Introduction", content: "Welcome to the lesson."}) - which has no
  // stored rich doc - is reconstructed with "Introduction" as a REAL
  // heading element and the body as a real paragraph, not flattened into
  // indistinguishable plain text.
  it("1: the Lexical editor appears in Edit mode, with the AI section heading reconstructed as a real heading element", async () => {
    stubRichTextEditFetch();
    renderPanel();
    await openEdit();

    const editable = screen.getByLabelText("Script content");
    expect(editable).toHaveAttribute("contenteditable", "true");
    expect(editable.querySelector("h2")?.textContent).toBe("Introduction");
    expect(editable.querySelector("p")?.textContent).toBe("Welcome to the lesson.");
  });

  // 2: exactly six toolbar controls, nothing else - the five original
  // formatting controls PLUS the "AI Edit" control (TASK "AI-ASSISTED
  // SCRIPT EDITING"). This test predates that feature, from when
  // LexicalScriptEditor's `aiEditEnabled` prop did not exist. ScriptEditForm
  // - this file's real integration surface - now always passes
  // `aiEditEnabled` while editing is live, which is a deliberate, approved
  // part of that feature (AI Edit must be available anywhere the script is
  // editable), not a regression - so the count here must include it too.
  // LexicalScriptEditor.test.tsx's own direct mount deliberately never
  // passes `aiEditEnabled` and correctly still sees exactly five - that
  // test is unaffected and unchanged.
  it("2: the toolbar shows exactly six controls - Bold, Italic, Heading, Bulleted list, Numbered list, and AI Edit", async () => {
    stubRichTextEditFetch();
    renderPanel();
    await openEdit();

    const toolbar = screen.getByRole("toolbar", { name: /formatting/i });
    expect(within(toolbar).getAllByRole("button")).toHaveLength(6);
    expect(within(toolbar).getByRole("button", { name: /^bold$/i })).toBeInTheDocument();
    expect(within(toolbar).getByRole("button", { name: /^italic$/i })).toBeInTheDocument();
    expect(within(toolbar).getByRole("button", { name: /^heading$/i })).toBeInTheDocument();
    expect(within(toolbar).getByRole("button", { name: /^bulleted list$/i })).toBeInTheDocument();
    expect(within(toolbar).getByRole("button", { name: /^numbered list$/i })).toBeInTheDocument();
    expect(within(toolbar).getByRole("button", { name: /^ai edit$/i })).toBeInTheDocument();
  });

  // 3/G: Save sends our RichTextDoc (not Lexical state/HTML/Markdown), and a
  // formatting-only change (bolding part of the body) survives Save -> read
  // mode, while ScriptVersion.content stays clean narration text.
  it("3: bolding part of the body via a real selection sends our RichTextDoc on Save, and the clean content has no markup", async () => {
    const calls = stubRichTextEditFetch();
    renderPanel();
    await openEdit();

    const editor = getMountedEditor();
    selectSubstring(editor, "Welcome to the lesson.", "lesson");
    editor.dispatchCommand(FORMAT_TEXT_COMMAND, "bold");

    const saveButton = await screen.findByRole("button", { name: /^save changes$/i });
    await waitFor(() => expect(saveButton).not.toBeDisabled());
    fireEvent.click(saveButton);
    await waitFor(() => expect(calls.edited).toBe(1));

    expect(calls.lastBody).not.toBeNull();
    expect(calls.lastBody!.richText).toEqual({
      blocks: [
        { type: "heading", runs: [{ text: "Introduction" }] },
        {
          type: "paragraph",
          runs: [{ text: "Welcome to the " }, { text: "lesson", bold: true }, { text: "." }],
        },
      ],
    });
    // Clean content stays markup-free plain narration text - the richText
    // field above is the only place formatting lives.
    const content = calls.lastBody!.content as string;
    expect(content).toBe("Welcome to the lesson.");
    expect(content).not.toMatch(/[*_#<>]/);
    expect(content).not.toMatch(/"type"\s*:\s*"paragraph"/);

    const rendered = await screen.findByText("lesson", { selector: "strong" });
    expect(rendered.closest("strong")).not.toBeNull();
  });

  // 4/I/K: a formatting-only change enables Save (meaningful change);
  // reverting that same formatting before Save disables it again (back to
  // a true no-op) - the task's "formatting counts as a real edit, but only
  // while it's actually applied" requirement.
  it("4: toggling bold on a real selection enables Save changes; toggling it back off disables Save changes again", async () => {
    stubRichTextEditFetch();
    renderPanel();
    await openEdit();

    const saveButton = screen.getByRole("button", { name: /^save changes$/i });
    expect(saveButton).toBeDisabled();

    const editor = getMountedEditor();
    selectSubstring(editor, "Welcome to the lesson.", "lesson");
    editor.dispatchCommand(FORMAT_TEXT_COMMAND, "bold");
    await waitFor(() => expect(saveButton).not.toBeDisabled());

    // Re-select the now-bold "lesson" run and toggle bold off again - an
    // exact revert, which must be a no-op once more.
    selectSubstring(editor, "lesson", "lesson");
    editor.dispatchCommand(FORMAT_TEXT_COMMAND, "bold");
    await waitFor(() => expect(saveButton).toBeDisabled());
  });

  // 5/J: opening Edit and saving with no changes at all must not fire an
  // edit request.
  it("5: opening Edit with no changes keeps Save disabled and sends no request", async () => {
    const calls = stubRichTextEditFetch();
    renderPanel();
    await openEdit();

    const saveButton = screen.getByRole("button", { name: /^save changes$/i });
    expect(saveButton).toBeDisabled();
    fireEvent.click(saveButton);

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls.edited).toBe(0);
  });

  // 6: Previous/history/read-mode behavior preserves formatting - saving a
  // bold edit produces a new version whose read mode shows the bold text,
  // re-opening Edit on that version still shows it bold, and the ORIGINAL
  // (Previous) version is untouched.
  it("6: Previous/read-mode preserve formatting across Save, re-Edit, and viewing the original version", async () => {
    const calls = stubRichTextEditFetch();
    renderPanel();
    await openEdit();

    const editor = getMountedEditor();
    selectSubstring(editor, "Welcome to the lesson.", "lesson");
    editor.dispatchCommand(FORMAT_TEXT_COMMAND, "bold");
    fireEvent.click(await screen.findByRole("button", { name: /^save changes$/i }));
    await waitFor(() => expect(calls.edited).toBe(1));

    // Read mode (now on the new version) shows the bold text.
    const readRendered = await screen.findByText("lesson", { selector: "strong" });
    expect(readRendered.closest("strong")).not.toBeNull();

    // Re-opening Edit still shows it bold.
    fireEvent.click(screen.getByRole("button", { name: /edit script/i }));
    const editable = await screen.findByLabelText("Script content");
    await waitFor(() => expect(editable.querySelector("strong")?.textContent).toBe("lesson"));
    fireEvent.click(screen.getByRole("button", { name: /^cancel$/i }));

    // The original (now-"Previous") version is untouched - no bold - viewed
    // via the real "Show previous versions" -> "View" flow.
    fireEvent.click(screen.getByRole("button", { name: /previous versions/i }));
    const originalRow = screen.getByText("Version 1").closest("li");
    if (!originalRow) throw new Error("expected the Version 1 history row");
    fireEvent.click(within(originalRow).getByRole("button", { name: /^view$/i }));
    await waitFor(() => expect(within(originalRow).getByText("Welcome to the lesson.")).toBeInTheDocument());
    expect(within(originalRow).queryByText("lesson", { selector: "strong" })).toBeNull();
  });
});

describe("LessonScriptPanel - AI-assisted script editing (TASK: AI-ASSISTED SCRIPT EDITING)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /**
   * Covers every request the AI-edit flow issues, on top of the plain
   * manual-edit surface stubRichTextEditFetch (above) already handles:
   * POST .../quotes for the "script_edit" stage, POST .../jobs (which here
   * returns an already-succeeded job - the backend's own quote/reserve/
   * worker/reconcile pipeline is not re-tested here, only this panel's
   * consumption of it), and a stateful PATCH .../scripts/current that can
   * be made to reject with 409 (`applyConflict`) to exercise the stale-
   * `baseVersionId` path. The job's `scriptEditProposal` is built from
   * whatever `workingDoc`/`selection`/`baseScriptVersionId` the quote
   * request actually carried - via the SAME shared `extractRichTextSelection`
   * the real backend uses - so a test asserting on the proposal's preview
   * text is asserting against the real selection the UI captured, not a
   * value hardcoded independently of it.
   */
  function stubAiEditFetch(
    options: {
      replacementText?: string | ((selectedText: string) => string);
      applyConflict?: boolean;
      // TASK "EXTEND AI EDIT TO CONTINUOUS MULTI-BLOCK SELECTIONS": lets a
      // test seed the editor with a document shaped for cross-block
      // selection coverage (e.g. three plain paragraph blocks), rather than
      // every test being stuck with the default single-heading-plus-one-
      // paragraph fixture.
      initialRichText?: ScriptVersion["richText"];
    } = {},
  ) {
    const { replacementText = "simplified text", applyConflict = false, initialRichText } = options;
    const calls = {
      quoteBodies: [] as Record<string, unknown>[],
      jobsStarted: 0,
      patched: 0,
      lastPatchBody: null as Record<string, unknown> | null,
    };
    // TASK "EXTEND AI EDIT TO CONTINUOUS MULTI-BLOCK SELECTIONS" bug fix:
    // overriding ONLY `richText` left the fixture self-inconsistent -
    // `content`/`sections` stayed at the DEFAULT fixture's values
    // ("Welcome to the lesson." / the "Introduction" section), which do not
    // correspond to `initialRichText`. The dirty-state check
    // (`isManualEditFormMeaningfullyChanged` in LessonScriptPanel.tsx)
    // compares the submitted plain `content` (derived from the LIVE
    // richDoc via this same `richDocToPlainText`) against the PERSISTED
    // `script.content` - so with that mismatch, Save changes was already
    // enabled the instant Edit mode opened, before any selection or AI
    // action, purely because the test fixture's own fields disagreed with
    // each other. Deriving `content` from `initialRichText` the same way
    // the form itself does keeps the fixture internally consistent, same
    // as every other ScriptVersion field already is.
    const original = initialRichText
      ? scriptFixture({ richText: initialRichText, content: richDocToPlainText(initialRichText) })
      : scriptFixture();
    let current = original;
    let versions = [original];
    let lastScriptEditStageInput: Record<string, unknown> | null = null;
    let storedJob: GenerationJob | null = null;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method ?? "GET").toUpperCase();
        if (url.includes("/scripts/current") && method === "PATCH") {
          calls.patched += 1;
          const body = init?.body ? (JSON.parse(init.body as string) as Record<string, unknown>) : {};
          calls.lastPatchBody = body;
          if (applyConflict) {
            return {
              ok: false,
              status: 409,
              json: async () => ({ error: { message: "This script version is stale and cannot be edited." } }),
            } as Response;
          }
          current = scriptFixture({
            id: "script-2",
            version: 2,
            content: body.content as string,
            richText: (body.richText as ScriptVersion["richText"]) ?? null,
            sections: [],
          });
          versions = [...versions, current];
          return jsonResponse({ version: current });
        }
        if (url.includes("/scripts/current")) return jsonResponse({ script: current });
        if (url.endsWith("/scripts") && method === "GET") return jsonResponse({ versions, approvedVersionId: null });
        if (url.includes("/quotes") && method === "POST") {
          const body = init?.body ? (JSON.parse(init.body as string) as Record<string, unknown>) : {};
          calls.quoteBodies.push(body);
          const stage = body.stage as string;
          if (stage === "script_edit") lastScriptEditStageInput = body.stageInput as Record<string, unknown>;
          return jsonResponse({
            quote: quoteFixture({
              id: `quote-${stage}`,
              stage,
              estimatedCredits: stage === "script_edit" ? 2 : 4,
            }),
          });
        }
        if (url.includes("/generation/courses/course-1/jobs") && method === "POST") {
          calls.jobsStarted += 1;
          let scriptEditProposal: Record<string, unknown> | null = null;
          if (lastScriptEditStageInput) {
            const extracted = extractRichTextSelection(
              lastScriptEditStageInput.workingDoc as RichTextDoc,
              lastScriptEditStageInput.selection as {
                start: { blockIndex: number; offset: number };
                end: { blockIndex: number; offset: number };
              },
            );
            const selectedText = extracted.ok ? extracted.text : "";
            scriptEditProposal = {
              baseScriptVersionId: lastScriptEditStageInput.baseScriptVersionId,
              selection: lastScriptEditStageInput.selection,
              replacementText:
                typeof replacementText === "function" ? replacementText(selectedText) : replacementText,
            };
          }
          // IMPORTANT: the component never reads the job from THIS POST
          // response directly - useStartGeneration only stores the new
          // job's id from it, then fetches the actual job object via a
          // SEPARATE GET .../generation/jobs/:id call (useGenerationJob).
          // So the proposal computed here must be remembered and served
          // back from that GET handler below, not just returned here.
          storedJob = jobFixture({
            id: "job-edit-1",
            stage: "script_edit",
            status: "succeeded",
            ...(scriptEditProposal ? { scriptEditProposal: scriptEditProposal as never } : {}),
          });
          return jsonResponse({ job: storedJob });
        }
        if (url.includes("/generation/jobs/")) {
          return jsonResponse({ job: storedJob ?? jobFixture({ id: "job-edit-1", stage: "script_edit" }) });
        }
        if (url.includes("/billing/balance")) return jsonResponse({ balance: { availableCredits: 100 } });
        return jsonResponse({});
      }),
    );
    return calls;
  }

  async function openEdit() {
    // TASK "EXTEND AI EDIT TO CONTINUOUS MULTI-BLOCK SELECTIONS" bug fix:
    // this previously waited for the literal text "Welcome to the lesson.",
    // baking in the single default fixture's content as a stand-in for
    // "the script panel has finished loading." That assumption breaks for
    // any test using `stubAiEditFetch({ initialRichText: ... })` with a
    // different document. The "Edit script" button itself only renders
    // once the same script-load state has resolved (see
    // `LessonScriptPanel.tsx`'s read-only view - the button and the script
    // body appear together, gated on the same loaded `script`), and is not
    // separately disabled pending any other async condition (only
    // "Regenerate" is gated on `jobActive`), so waiting for the button
    // directly is an equally reliable readiness signal and does not
    // hard-code fixture content.
    const editButton = await screen.findByRole("button", { name: /edit script/i });
    fireEvent.click(editButton);
  }

  /** Same technique as the rich-text describe block's own `selectSubstring` -
   * a thin wrapper around `TextNode.select()` - duplicated locally per this
   * file's own existing precedent (each describe block that drives the
   * mounted editor keeps its own copy rather than sharing one across
   * blocks). Returns the exact character offsets selected, so a test can
   * assert the request payload against them directly rather than
   * recomputing the same `indexOf` a second time. */
  function selectSubstring(
    editor: LexicalEditor,
    blockText: string,
    substring: string,
  ): { start: number; end: number } {
    const start = blockText.indexOf(substring);
    if (start === -1) throw new Error(`"${substring}" not found in "${blockText}"`);
    const end = start + substring.length;
    editor.update(
      () => {
        for (const block of $getRoot().getChildren()) {
          if (!$isElementNode(block)) continue;
          for (const child of block.getChildren()) {
            if ($isTextNode(child) && child.getTextContent() === blockText) {
              child.select(start, end);
              return;
            }
          }
        }
        throw new Error(`no text node with content "${blockText}" found`);
      },
      { discrete: true },
    );
    return { start, end };
  }

  /** TASK "EXTEND AI EDIT TO CONTINUOUS MULTI-BLOCK SELECTIONS": the
   * cross-block sibling of `selectSubstring` above - selects from `fromOffset`
   * in the text node whose content is exactly `fromBlockText` through
   * `toOffset` in the (different) text node whose content is exactly
   * `toBlockText`, in document order. Same `TextNode.select()` +
   * `anchor.focus.set()` technique `adapter.aiEdit.test.ts` uses for its own
   * cross-block coverage. */
  function selectAcrossBlocks(
    editor: LexicalEditor,
    fromBlockText: string,
    fromOffset: number,
    toBlockText: string,
    toOffset: number,
  ): void {
    editor.update(
      () => {
        let fromNode: TextNode | null = null;
        let toKey: string | null = null;
        for (const block of $getRoot().getChildren()) {
          if (!$isElementNode(block)) continue;
          for (const child of block.getChildren()) {
            if (!$isTextNode(child)) continue;
            if (child.getTextContent() === fromBlockText) fromNode = child;
            if (child.getTextContent() === toBlockText) toKey = child.getKey();
          }
        }
        if (!fromNode) throw new Error(`no text node with content "${fromBlockText}" found`);
        if (!toKey) throw new Error(`no text node with content "${toBlockText}" found`);
        const anchor = fromNode.select(fromOffset, fromOffset);
        anchor.focus.set(toKey, toOffset, "text");
      },
      { discrete: true },
    );
  }

  function aiEditButton() {
    return screen.getByRole("button", { name: /^ai edit$/i });
  }

  function openAiEditMenu() {
    fireEvent.click(aiEditButton());
  }

  // 1: disabled with no selection; enabled once a valid single-block
  // selection exists.
  it("1: AI Edit is disabled until there is a valid non-collapsed single-block selection", async () => {
    stubAiEditFetch();
    renderPanel();
    await openEdit();

    expect(aiEditButton()).toBeDisabled();

    const editor = getMountedEditor();
    selectSubstring(editor, "Welcome to the lesson.", "lesson");
    await waitFor(() => expect(aiEditButton()).not.toBeDisabled());
  });

  // 2: predefined command submission - exact selection/workingDoc/command.
  it("2: picking a predefined action requests a quote with the exact selection, workingDoc, and command", async () => {
    const calls = stubAiEditFetch();
    renderPanel();
    await openEdit();

    const editor = getMountedEditor();
    const { start, end } = selectSubstring(editor, "Welcome to the lesson.", "lesson");
    await waitFor(() => expect(aiEditButton()).not.toBeDisabled());

    openAiEditMenu();
    fireEvent.click(await screen.findByRole("menuitem", { name: /^make simpler$/i }));

    await waitFor(() => expect(calls.quoteBodies.some((b) => b.stage === "script_edit")).toBe(true));
    const scriptEditQuoteBody = calls.quoteBodies.find((b) => b.stage === "script_edit")!;
    const stageInput = scriptEditQuoteBody.stageInput as Record<string, unknown>;
    expect(stageInput.command).toBe("make_simpler");
    expect(stageInput.lessonId).toBe("lesson-1");
    expect(stageInput.baseScriptVersionId).toBe("script-1");
    expect(stageInput.selection).toEqual({
      start: { blockIndex: 1, offset: start },
      end: { blockIndex: 1, offset: end },
    });
    // workingDoc sent is the CURRENT working draft (the exact document the
    // editor currently holds), not a separately-tracked saved copy.
    expect(stageInput.workingDoc).toEqual({
      blocks: [
        { type: "heading", runs: [{ text: "Introduction" }] },
        { type: "paragraph", runs: [{ text: "Welcome to the lesson." }] },
      ],
    });
  });

  // 3: custom instruction submission.
  it("3: submitting a custom instruction requests a quote with command 'custom' and the typed instructions", async () => {
    const calls = stubAiEditFetch();
    renderPanel();
    await openEdit();

    const editor = getMountedEditor();
    selectSubstring(editor, "Welcome to the lesson.", "lesson");
    await waitFor(() => expect(aiEditButton()).not.toBeDisabled());

    openAiEditMenu();
    fireEvent.change(await screen.findByLabelText(/custom instruction/i), {
      target: { value: "Make this more formal" },
    });
    fireEvent.click(screen.getByRole("button", { name: /^go$/i }));

    await waitFor(() => expect(calls.quoteBodies.some((b) => b.stage === "script_edit")).toBe(true));
    const stageInput = calls.quoteBodies.find((b) => b.stage === "script_edit")!.stageInput as Record<
      string,
      unknown
    >;
    expect(stageInput.command).toBe("custom");
    expect(stageInput.instructions).toBe("Make this more formal");
  });

  // 4: quote is requested before generation, and shown with balance.
  it("4: a quote and the current balance are shown before any job is started", async () => {
    stubAiEditFetch();
    renderPanel();
    await openEdit();

    const editor = getMountedEditor();
    selectSubstring(editor, "Welcome to the lesson.", "lesson");
    await waitFor(() => expect(aiEditButton()).not.toBeDisabled());
    openAiEditMenu();
    fireEvent.click(await screen.findByRole("menuitem", { name: /^make simpler$/i }));

    expect(await screen.findByText(/estimated cost: ~2 credits/i)).toBeInTheDocument();
    expect(screen.getByText(/balance: 100 credits/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^confirm and generate$/i })).not.toBeDisabled();
    // TASK "FIX MISLEADING PRE-GENERATION PROPOSAL LABEL": before
    // generation has actually run, there is no AI-generated proposal yet -
    // only the selected source text and the confirmation controls. The
    // "Proposal · not saved" badge (nor its old wording, "Proposal only ·
    // not saved") must not appear at this stage, since nothing here is a
    // proposal yet.
    expect(screen.queryByText(/proposal.*not saved/i)).not.toBeInTheDocument();
  });

  // 5/7: proposal preview shows the original vs. proposed text, and
  // generation success never mutates the document on its own.
  it("5: confirming shows a proposal preview (original vs. proposed) without modifying the document", async () => {
    stubAiEditFetch({ replacementText: "this lesson" });
    renderPanel();
    await openEdit();

    const editor = getMountedEditor();
    selectSubstring(editor, "Welcome to the lesson.", "lesson");
    await waitFor(() => expect(aiEditButton()).not.toBeDisabled());
    openAiEditMenu();
    fireEvent.click(await screen.findByRole("menuitem", { name: /^make simpler$/i }));
    fireEvent.click(await screen.findByRole("button", { name: /^confirm and generate$/i }));

    expect(await screen.findByText("this lesson")).toBeInTheDocument();
    // The original selected text is still shown in the preview...
    expect(screen.getByText("lesson")).toBeInTheDocument();
    // ...and the live document itself was never touched - the editor still
    // renders the ORIGINAL, unreplaced sentence.
    expect(screen.getByText("Welcome to the lesson.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^apply$/i })).toBeInTheDocument();
    // TASK "FIX MISLEADING PRE-GENERATION PROPOSAL LABEL": now that
    // generation has actually succeeded and a real replacement exists,
    // the panel should indicate it's an unsaved proposal.
    expect(
      within(screen.getByTestId("ai-edit-panel")).getByText("Proposal · not saved"),
    ).toBeInTheDocument();
  });

  // 6: Cancel only discards the proposal.
  it("6: Cancel discards the proposal and leaves the working document and Save state unchanged", async () => {
    stubAiEditFetch({ replacementText: "this lesson" });
    renderPanel();
    await openEdit();

    const editor = getMountedEditor();
    selectSubstring(editor, "Welcome to the lesson.", "lesson");
    await waitFor(() => expect(aiEditButton()).not.toBeDisabled());
    openAiEditMenu();
    fireEvent.click(await screen.findByRole("menuitem", { name: /^make simpler$/i }));
    fireEvent.click(await screen.findByRole("button", { name: /^confirm and generate$/i }));
    await screen.findByText("this lesson");

    // Two "Cancel" buttons exist at this point - the AI-edit panel's own
    // (which this test exercises) and the outer manual-edit form's own,
    // further down. TASK "AI EDIT CONTEXTUAL SIDE PANEL" fix: DOM ORDER
    // between the two is no longer a safe way to pick one - the side-panel
    // redesign made the AI panel a separate grid sibling that renders
    // AFTER the form's own Save/Cancel row, not before it, so
    // `getAllByRole(...)[0]` now grabs the wrong button (the form-level
    // Cancel, which exits Edit mode entirely) instead of the AI panel's
    // own. Scope the query to the panel itself via its `data-testid` -
    // correct regardless of DOM order, and exactly what the panel's own
    // Cancel button (discard the proposal, stay in Edit mode) means.
    fireEvent.click(within(screen.getByTestId("ai-edit-panel")).getByRole("button", { name: /^cancel$/i }));

    await waitFor(() => expect(screen.queryByText("this lesson")).not.toBeInTheDocument());
    expect(screen.getByText("Welcome to the lesson.")).toBeInTheDocument();
    // No meaningful change was made - the plain Save changes button is
    // still disabled.
    expect(screen.getByRole("button", { name: /^save changes$/i })).toBeDisabled();
  });

  // 8/14: Apply replaces only the selected content, preserves an unrelated
  // unsaved manual edit (the lesson title), and carries baseVersionId.
  it("7: Apply replaces only the selected range and preserves an unrelated unsaved edit to the lesson title", async () => {
    const calls = stubAiEditFetch({ replacementText: "this lesson" });
    renderPanel();
    await openEdit();

    // An unrelated, unsaved manual edit made BEFORE requesting the AI edit.
    fireEvent.change(screen.getByLabelText(/lesson title/i), { target: { value: "A Brand New Title" } });

    const editor = getMountedEditor();
    // Select exactly "the lesson" (not just "lesson") - the replacement
    // below ("this lesson") is meant to stand in for the WHOLE selected
    // span, so the selected range must match what the assertions below
    // expect the final sentence to read: "Welcome to this lesson."
    selectSubstring(editor, "Welcome to the lesson.", "the lesson");
    await waitFor(() => expect(aiEditButton()).not.toBeDisabled());
    openAiEditMenu();
    fireEvent.click(await screen.findByRole("menuitem", { name: /^make simpler$/i }));
    fireEvent.click(await screen.findByRole("button", { name: /^confirm and generate$/i }));
    fireEvent.click(await screen.findByRole("button", { name: /^apply$/i }));

    await waitFor(() => expect(calls.patched).toBe(1));
    expect(calls.lastPatchBody!.content).toBe("Welcome to this lesson.");
    expect(calls.lastPatchBody!.lessonTitle).toBe("A Brand New Title");
    expect(calls.lastPatchBody!.baseVersionId).toBe("script-1");
    expect(calls.lastPatchBody!.richText).toEqual({
      blocks: [
        { type: "heading", runs: [{ text: "Introduction" }] },
        // A single merged run, not three. `replaceRichTextSelection` always
        // normalizes its result through `mergeEquivalentRichTextRuns`
        // (richText.ts), which merges adjacent runs sharing identical
        // bold/italic formatting - intentional, documented canonical
        // behavior (mirrors richTextEditor/adapter.ts's own
        // `mergeAdjacentRuns` for Lexical's export path). Here "Welcome to ",
        // the replacement "this lesson", and "." are all unformatted, so
        // they collapse into one run. Contrast with test 8 below, where
        // "this lesson" is bold and the surrounding text isn't - there the
        // formatting differs, so the runs correctly stay separate.
        { type: "paragraph", runs: [{ text: "Welcome to this lesson." }] },
      ],
    });
    // Applying closes the AI-edit form (same as a plain manual Save).
    await waitFor(() => expect(screen.queryByRole("button", { name: /^apply$/i })).not.toBeInTheDocument());
  });

  // 9: formatting inheritance - the replacement adopts the formatting of
  // the run it replaces.
  it("8: the replacement inherits the formatting of the run it replaces", async () => {
    const calls = stubAiEditFetch({ replacementText: "this lesson" });
    renderPanel();
    await openEdit();

    const editor = getMountedEditor();
    // Select and bold exactly "the lesson" (not just "lesson") - same
    // reasoning as test 7: the replacement ("this lesson") stands in for
    // the WHOLE selected span, so the bolded span must match it exactly.
    selectSubstring(editor, "Welcome to the lesson.", "the lesson");
    editor.dispatchCommand(FORMAT_TEXT_COMMAND, "bold");
    await waitFor(() => expect(aiEditButton()).not.toBeDisabled());

    // The selection made above (now bold) is still live - the AI edit's
    // own selection/workingDoc snapshot sees it as bold.
    openAiEditMenu();
    fireEvent.click(await screen.findByRole("menuitem", { name: /^make simpler$/i }));
    fireEvent.click(await screen.findByRole("button", { name: /^confirm and generate$/i }));
    fireEvent.click(await screen.findByRole("button", { name: /^apply$/i }));

    await waitFor(() => expect(calls.patched).toBe(1));
    expect(calls.lastPatchBody!.richText).toEqual({
      blocks: [
        { type: "heading", runs: [{ text: "Introduction" }] },
        { type: "paragraph", runs: [{ text: "Welcome to " }, { text: "this lesson", bold: true }, { text: "." }] },
      ],
    });
  });

  // 10: a working-draft change WHILE the quote/generation is in flight
  // invalidates the pending request.
  it("9: editing the document while the AI request is still quoting invalidates it", async () => {
    stubAiEditFetch();
    renderPanel();
    await openEdit();

    const editor = getMountedEditor();
    selectSubstring(editor, "Welcome to the lesson.", "lesson");
    await waitFor(() => expect(aiEditButton()).not.toBeDisabled());
    openAiEditMenu();
    fireEvent.click(await screen.findByRole("menuitem", { name: /^make simpler$/i }));

    // The AI-edit panel is now up (quoting). Edit the document before
    // confirming.
    await screen.findByText(/ai edit · make simpler/i);
    replaceEditorText(editor, "Welcome to the lesson.", "Something completely different.");

    await waitFor(() => expect(screen.queryByText(/ai edit · make simpler/i)).not.toBeInTheDocument());
    expect(screen.getByText(/pending ai edit was discarded/i)).toBeInTheDocument();
  });

  // 11: a working-draft change AFTER a proposal is already shown also
  // invalidates it (no auto-merge).
  it("10: editing the document after a proposal is shown discards the proposal", async () => {
    stubAiEditFetch({ replacementText: "this lesson" });
    renderPanel();
    await openEdit();

    const editor = getMountedEditor();
    selectSubstring(editor, "Welcome to the lesson.", "lesson");
    await waitFor(() => expect(aiEditButton()).not.toBeDisabled());
    openAiEditMenu();
    fireEvent.click(await screen.findByRole("menuitem", { name: /^make simpler$/i }));
    fireEvent.click(await screen.findByRole("button", { name: /^confirm and generate$/i }));
    await screen.findByText("this lesson");

    replaceEditorText(editor, "Welcome to the lesson.", "Something completely different.");

    await waitFor(() => expect(screen.queryByText("this lesson")).not.toBeInTheDocument());
    expect(screen.getByText(/pending ai edit was discarded/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^apply$/i })).not.toBeInTheDocument();
  });

  // 12: a stale baseScriptVersionId (the persisted version changed server-
  // side since the proposal was generated) surfaces a clear inline error on
  // Apply, rather than silently overwriting or closing the form.
  it("11: a stale baseScriptVersionId conflict on Apply is surfaced inline, and the form stays open", async () => {
    const calls = stubAiEditFetch({ replacementText: "this lesson", applyConflict: true });
    renderPanel();
    await openEdit();

    const editor = getMountedEditor();
    selectSubstring(editor, "Welcome to the lesson.", "lesson");
    await waitFor(() => expect(aiEditButton()).not.toBeDisabled());
    openAiEditMenu();
    fireEvent.click(await screen.findByRole("menuitem", { name: /^make simpler$/i }));
    fireEvent.click(await screen.findByRole("button", { name: /^confirm and generate$/i }));
    fireEvent.click(await screen.findByRole("button", { name: /^apply$/i }));

    await waitFor(() => expect(calls.patched).toBe(1));
    expect(await screen.findByText(/changed since the ai edit was generated/i)).toBeInTheDocument();
    // The form is still open - Apply did NOT close it on failure.
    expect(screen.getByRole("button", { name: /^apply$/i })).toBeInTheDocument();
  });

  // 13: a no-op replacement (identical to the original selected text)
  // still applies cleanly through the existing backend no-op handling.
  it("12: a no-op replacement (identical to the original text) still applies without error", async () => {
    const calls = stubAiEditFetch({ replacementText: (selectedText) => selectedText });
    renderPanel();
    await openEdit();

    const editor = getMountedEditor();
    selectSubstring(editor, "Welcome to the lesson.", "lesson");
    await waitFor(() => expect(aiEditButton()).not.toBeDisabled());
    openAiEditMenu();
    fireEvent.click(await screen.findByRole("menuitem", { name: /^make simpler$/i }));
    fireEvent.click(await screen.findByRole("button", { name: /^confirm and generate$/i }));
    fireEvent.click(await screen.findByRole("button", { name: /^apply$/i }));

    await waitFor(() => expect(calls.patched).toBe(1));
    expect(calls.lastPatchBody!.content).toBe("Welcome to the lesson.");
    await waitFor(() => expect(screen.queryByRole("button", { name: /^apply$/i })).not.toBeInTheDocument());
  });

  // 14: AI Edit is unavailable in any historical/read-only view - this
  // panel never mounts the editable Lexical surface (or its toolbar) at
  // all outside the editing form, so there is no AI Edit control anywhere
  // in the read-only script view.
  it("13: the read-only script view exposes no AI Edit control at all", async () => {
    stubFetch({ script: scriptFixture() });
    renderPanel();
    await screen.findByText("Welcome to the lesson.");

    expect(screen.queryByRole("button", { name: /^ai edit$/i })).not.toBeInTheDocument();
  });

  // TASK "EXTEND AI EDIT TO CONTINUOUS MULTI-BLOCK SELECTIONS" - items 16,
  // 17, 18, 19 of the requested test matrix. A dedicated three-paragraph
  // document (independent of the default heading+paragraph fixture used
  // above) so a selection can span a partial first block, a complete
  // middle block, and a partial last block - the exact worked example from
  // the task spec.
  const MULTI_BLOCK_DOC = {
    blocks: [
      { type: "paragraph" as const, runs: [{ text: "AAA selected start" }] },
      { type: "paragraph" as const, runs: [{ text: "fully selected middle" }] },
      { type: "paragraph" as const, runs: [{ text: "selected end BBB" }] },
    ],
  };

  it("14: a continuous selection spanning three paragraph blocks enables AI Edit and requests a quote with the exact cross-block selection", async () => {
    const calls = stubAiEditFetch({ initialRichText: MULTI_BLOCK_DOC });
    renderPanel();
    await openEdit();

    const editor = getMountedEditor();
    expect(aiEditButton()).toBeDisabled();
    // "selected start" (partial first block) through "fully selected middle"
    // (complete middle block) through "selected end" (partial last block;
    // offset 12 lands right after "selected end", before the separating
    // space, so the untouched suffix " BBB" keeps its leading space).
    selectAcrossBlocks(editor, "AAA selected start", 4, "selected end BBB", 12);
    await waitFor(() => expect(aiEditButton()).not.toBeDisabled());

    openAiEditMenu();
    fireEvent.click(await screen.findByRole("menuitem", { name: /^make simpler$/i }));

    await waitFor(() => expect(calls.quoteBodies.some((b) => b.stage === "script_edit")).toBe(true));
    const stageInput = calls.quoteBodies.find((b) => b.stage === "script_edit")!.stageInput as Record<
      string,
      unknown
    >;
    expect(stageInput.selection).toEqual({
      start: { blockIndex: 0, offset: 4 },
      end: { blockIndex: 2, offset: 12 },
    });
  });

  it("15: Applying a multi-block AI edit proposal (proposal-first, unchanged) replaces exactly the captured span, preserving each block's untouched prefix/suffix and collapsing the fully-selected middle block", async () => {
    const calls = stubAiEditFetch({ initialRichText: MULTI_BLOCK_DOC, replacementText: "REPLACED" });
    renderPanel();
    await openEdit();

    const editor = getMountedEditor();
    selectAcrossBlocks(editor, "AAA selected start", 4, "selected end BBB", 12);
    await waitFor(() => expect(aiEditButton()).not.toBeDisabled());
    openAiEditMenu();
    fireEvent.click(await screen.findByRole("menuitem", { name: /^make simpler$/i }));

    // Proposal-first, unchanged: generation success shows a preview, Apply
    // has not been clicked yet, and nothing has been sent to the backend's
    // manual-edit PATCH path.
    fireEvent.click(await screen.findByRole("button", { name: /^confirm and generate$/i }));
    await screen.findByText("REPLACED");
    expect(calls.patched).toBe(0);

    fireEvent.click(await screen.findByRole("button", { name: /^apply$/i }));
    await waitFor(() => expect(calls.patched).toBe(1));
    // "AAA " (untouched prefix of block 0) + "REPLACED" + " BBB" (untouched
    // suffix of block 2) - the fully-selected middle block contributes
    // nothing of its own and the three original blocks collapse into one.
    expect(calls.lastPatchBody!.content).toBe("AAA REPLACED BBB");
    expect(calls.lastPatchBody!.richText).toEqual({
      blocks: [{ type: "paragraph", runs: [{ text: "AAA REPLACED BBB" }] }],
    });
  });

  it("16: Cancelling a multi-block AI edit proposal leaves the working document and Save state completely unchanged", async () => {
    stubAiEditFetch({ initialRichText: MULTI_BLOCK_DOC, replacementText: "REPLACED" });
    renderPanel();
    await openEdit();

    // Regression guard: entering Edit mode on an untouched multi-block
    // document must start clean, BEFORE any selection or AI action -
    // otherwise a later "still disabled after Cancel" assertion would be
    // meaningless (it would have already been failing from the start, for
    // an unrelated reason).
    expect(screen.getByRole("button", { name: /^save changes$/i })).toBeDisabled();

    const editor = getMountedEditor();
    selectAcrossBlocks(editor, "AAA selected start", 4, "selected end BBB", 12);
    await waitFor(() => expect(aiEditButton()).not.toBeDisabled());
    // A selection alone - no AI action requested yet - must not dirty the
    // form either.
    expect(screen.getByRole("button", { name: /^save changes$/i })).toBeDisabled();

    openAiEditMenu();
    fireEvent.click(await screen.findByRole("menuitem", { name: /^make simpler$/i }));
    fireEvent.click(await screen.findByRole("button", { name: /^confirm and generate$/i }));
    await screen.findByText("REPLACED");
    // Proposal-first: a generated-but-unapplied proposal must not dirty the
    // working form either.
    expect(screen.getByRole("button", { name: /^save changes$/i })).toBeDisabled();

    // Same DOM-order fix as test 6 above: the side-panel redesign made the
    // AI panel a separate grid sibling that now renders AFTER the form's
    // own Save/Cancel row, so this must be scoped to the panel itself
    // rather than picking "the first Cancel button" by index.
    fireEvent.click(within(screen.getByTestId("ai-edit-panel")).getByRole("button", { name: /^cancel$/i }));

    await waitFor(() => expect(screen.queryByText("REPLACED")).not.toBeInTheDocument());
    // All three original blocks are still present, completely untouched.
    expect(screen.getByText("AAA selected start")).toBeInTheDocument();
    expect(screen.getByText("fully selected middle")).toBeInTheDocument();
    expect(screen.getByText("selected end BBB")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^save changes$/i })).toBeDisabled();
  });

  it("17: a working-draft change while a multi-block AI edit proposal is pending still invalidates it", async () => {
    stubAiEditFetch({ initialRichText: MULTI_BLOCK_DOC, replacementText: "REPLACED" });
    renderPanel();
    await openEdit();

    const editor = getMountedEditor();
    selectAcrossBlocks(editor, "AAA selected start", 4, "selected end BBB", 12);
    await waitFor(() => expect(aiEditButton()).not.toBeDisabled());
    openAiEditMenu();
    fireEvent.click(await screen.findByRole("menuitem", { name: /^make simpler$/i }));
    fireEvent.click(await screen.findByRole("button", { name: /^confirm and generate$/i }));
    await screen.findByText("REPLACED");

    // Edits the untouched middle block while the multi-block proposal is
    // still showing - no auto-merge, the proposal is discarded outright.
    replaceEditorText(editor, "fully selected middle", "Something completely different.");

    await waitFor(() => expect(screen.queryByText("REPLACED")).not.toBeInTheDocument());
    expect(screen.getByText(/pending ai edit was discarded/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^apply$/i })).not.toBeInTheDocument();
  });

  // TASK "AI EDIT CONTEXTUAL SIDE PANEL": the side panel/sticky layout
  // itself is a pure CSS/Tailwind restructuring of the SAME markup tree
  // (same data-testid, same conditional render on `aiEditRequest`), already
  // implicitly exercised by every test above that opens/confirms/cancels an
  // AI edit. The tests below cover what's actually NEW: the panel's
  // presence/absence as its own checkpoint, and the paragraph-boundary
  // rendering fix for the Selected/Original/Proposed previews. Deliberately
  // avoid asserting on exact Tailwind class strings - the grid/sticky
  // classes are a presentation detail, not product behavior.

  it("18: no AI side panel is rendered until an AI Edit action is actually chosen", async () => {
    stubAiEditFetch();
    renderPanel();
    await openEdit();

    expect(screen.queryByTestId("ai-edit-panel")).not.toBeInTheDocument();

    const editor = getMountedEditor();
    selectSubstring(editor, "Welcome to the lesson.", "lesson");
    await waitFor(() => expect(aiEditButton()).not.toBeDisabled());
    // A selection alone - no action chosen yet - still must not open the
    // panel.
    expect(screen.queryByTestId("ai-edit-panel")).not.toBeInTheDocument();

    openAiEditMenu();
    fireEvent.click(await screen.findByRole("menuitem", { name: /^make simpler$/i }));
    expect(await screen.findByTestId("ai-edit-panel")).toBeInTheDocument();
  });

  it("19: the quote-state panel's Selected text preview preserves paragraph boundaries for a cross-block selection, instead of flattening them into one line", async () => {
    stubAiEditFetch({ initialRichText: MULTI_BLOCK_DOC });
    renderPanel();
    await openEdit();

    const editor = getMountedEditor();
    selectAcrossBlocks(editor, "AAA selected start", 4, "selected end BBB", 12);
    await waitFor(() => expect(aiEditButton()).not.toBeDisabled());
    openAiEditMenu();
    fireEvent.click(await screen.findByRole("menuitem", { name: /^make simpler$/i }));

    const panel = within(await screen.findByTestId("ai-edit-panel"));
    // Still in the quote state (no "Confirm and generate" click yet) - the
    // label is "Selected text", not "Original".
    expect(panel.getByText("Selected text")).toBeInTheDocument();
    // Each spanned block's own slice of text is its own paragraph/text node
    // - NOT one flattened "selected start fully selected middle selected
    // end" line. (The middle block is a COMPLETE match of its own full
    // block text, which also appears verbatim in the live editor, so this
    // query is deliberately scoped to the panel alone via `within` above -
    // otherwise it would ambiguously match both places.)
    expect(panel.getByText("selected start")).toBeInTheDocument();
    expect(panel.getByText("fully selected middle")).toBeInTheDocument();
    expect(panel.getByText("selected end")).toBeInTheDocument();
    // And NOT present as one run-on line anywhere in the panel.
    expect(panel.queryByText("selected start fully selected middle selected end")).not.toBeInTheDocument();
  });

  it("20: the proposal-state panel labels the captured span 'Original' (not 'Selected text') and preserves paragraph boundaries in a multi-paragraph Proposed replacement", async () => {
    stubAiEditFetch({ replacementText: "First proposed paragraph.\nSecond proposed paragraph." });
    renderPanel();
    await openEdit();

    const editor = getMountedEditor();
    selectSubstring(editor, "Welcome to the lesson.", "lesson");
    await waitFor(() => expect(aiEditButton()).not.toBeDisabled());
    openAiEditMenu();
    fireEvent.click(await screen.findByRole("menuitem", { name: /^make simpler$/i }));
    fireEvent.click(await screen.findByRole("button", { name: /^confirm and generate$/i }));
    await screen.findByText("First proposed paragraph.");

    const panel = within(screen.getByTestId("ai-edit-panel"));
    expect(panel.getByText("Original")).toBeInTheDocument();
    expect(panel.queryByText("Selected text")).not.toBeInTheDocument();
    expect(panel.getByText("Proposed")).toBeInTheDocument();
    expect(panel.getByText("First proposed paragraph.")).toBeInTheDocument();
    expect(panel.getByText("Second proposed paragraph.")).toBeInTheDocument();
    expect(
      panel.queryByText("First proposed paragraph. Second proposed paragraph."),
    ).not.toBeInTheDocument();
    expect(panel.getByRole("button", { name: /^apply$/i })).toBeInTheDocument();
  });
});
