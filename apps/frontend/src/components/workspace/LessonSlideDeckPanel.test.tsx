import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LessonSlideDeckPanel } from "./LessonSlideDeckPanel";
import type { ScriptVersion, Slide, SlideDeckVersion } from "@ai-course-builder/shared";

const now = new Date().toISOString();

function renderPanel() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <LessonSlideDeckPanel courseId="course-1" lessonId="lesson-1" />
    </QueryClientProvider>,
  );
}

function jsonResponse(body: unknown) {
  return { ok: true, status: 200, json: async () => body } as Response;
}

function scriptVersionFixture(overrides: Partial<ScriptVersion> = {}): ScriptVersion {
  return {
    id: "script-1",
    lessonId: "lesson-1",
    courseId: "course-1",
    outlineVersionId: "outline-1",
    generationJobId: null,
    version: 1,
    lessonTitle: "What is ML?",
    objectives: [],
    content: "",
    sections: [{ id: "section-1", heading: "Intro", content: "..." }],
    sourceReferences: [],
    richText: null,
    instructions: null,
    status: "approved",
    wordCount: 10,
    durationSeconds: 10,
    approvedAt: now,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function slideFixture(overrides: Partial<Slide> = {}): Slide {
  return {
    id: "slide-1",
    order: 1,
    title: "Welcome",
    bullets: ["Point one", "Point two"],
    mapping: { scriptVersionId: "script-1", scriptSectionId: "section-1" },
    ...overrides,
  };
}

function deckFixture(overrides: Partial<SlideDeckVersion> = {}): SlideDeckVersion {
  return {
    id: "deck-1",
    lessonId: "lesson-1",
    courseId: "course-1",
    scriptVersionId: "script-1",
    generationJobId: null,
    version: 1,
    slides: [slideFixture()],
    instructions: null,
    status: "in_review",
    pptxFile: null,
    approvedAt: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

/**
 * Stubs the two queries LessonSlideDeckPanel reads: the script-versions
 * list (the readiness source, post-fix - see scriptVersionsFixture docs
 * below) and the current slide deck. `versions`/`approvedVersionId` let
 * each lock test case set up exactly the Lesson.approvedScriptVersionId +
 * that version's own status combination it needs, independent of which
 * ScriptVersion happens to be "current" (highest version).
 */
function stubFetch(
  versions: ScriptVersion[],
  approvedVersionId: string | null,
  deck: SlideDeckVersion | null = null,
) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.endsWith("/scripts") && method === "GET") {
        return jsonResponse({ versions, approvedVersionId });
      }
      if (url.includes("/slides/current")) {
        return jsonResponse({ deck });
      }
      if (url.endsWith("/slides") && method === "GET") {
        return jsonResponse({ versions: deck ? [deck] : [], approvedVersionId: null });
      }
      return jsonResponse({});
    }),
  );
}

describe("LessonSlideDeckPanel - slides unlock gate (regression coverage for the approved-vs-current mismatch)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("A: locks slides when there is no approved script, even though a current (in_review) script exists", async () => {
    stubFetch([scriptVersionFixture({ status: "in_review" })], null);
    renderPanel();

    expect(await screen.findByText(/approve the script above/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /generate slides/i })).not.toBeInTheDocument();
  });

  it("B: unlocks slides when the current/latest script is itself the approved one", async () => {
    const approved = scriptVersionFixture({ id: "script-1", version: 1, status: "approved" });
    stubFetch([approved], "script-1");
    renderPanel();

    expect(await screen.findByRole("button", { name: /generate slides/i })).toBeInTheDocument();
    expect(screen.queryByText(/approve the script above/i)).not.toBeInTheDocument();
  });

  it("C (critical regression case): keeps slides UNLOCKED when a newer in_review draft exists but the approved pointer still references the untouched approved version", async () => {
    const approvedV1 = scriptVersionFixture({ id: "script-1", version: 1, status: "approved" });
    const draftV2 = scriptVersionFixture({ id: "script-2", version: 2, status: "in_review" });
    // versions list mirrors the real "current = highest version" ordering
    // (newest first) - script-2 is current/latest, but script-1 is still
    // the lesson's approved dependency.
    stubFetch([draftV2, approvedV1], "script-1");
    renderPanel();

    expect(await screen.findByRole("button", { name: /generate slides/i })).toBeInTheDocument();
    expect(screen.queryByText(/approve the script above/i)).not.toBeInTheDocument();
  });

  it("D: locks slides when the approved pointer references a version that is now stale", async () => {
    const staleApproved = scriptVersionFixture({ id: "script-1", version: 1, status: "stale" });
    stubFetch([staleApproved], "script-1");
    renderPanel();

    expect(await screen.findByText(/approve the script above/i)).toBeInTheDocument();
  });

  it("E: treats a waived approved script the same as an approved one - slides stay unlocked", async () => {
    const waived = scriptVersionFixture({ id: "script-1", version: 1, status: "waived" });
    stubFetch([waived], "script-1");
    renderPanel();

    expect(await screen.findByRole("button", { name: /generate slides/i })).toBeInTheDocument();
  });
});

describe("LessonSlideDeckPanel - generated-deck functionality", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const readyScript = [scriptVersionFixture({ id: "script-1", version: 1, status: "approved" })];

  it("shows the empty-deck message once unlocked and no deck exists yet", async () => {
    stubFetch(readyScript, "script-1", null);
    renderPanel();

    expect(await screen.findByText(/no slide deck generated yet/i)).toBeInTheDocument();
  });

  it("renders a generated deck's slides, version, status, and slide count", async () => {
    stubFetch(readyScript, "script-1", deckFixture());
    renderPanel();

    expect(await screen.findByText("Welcome")).toBeInTheDocument();
    expect(screen.getByText("Point one")).toBeInTheDocument();
    expect(screen.getByText("Version 1")).toBeInTheDocument();
    expect(screen.getByText("in_review")).toBeInTheDocument();
    expect(screen.getByText("1 slides")).toBeInTheDocument();
  });

  it("shows Approve slides only for an in_review deck, and hides it (with a stale banner) once stale", async () => {
    stubFetch(readyScript, "script-1", deckFixture({ status: "in_review" }));
    const inReview = renderPanel();
    await inReview.findByText("Welcome");
    expect(inReview.getByRole("button", { name: /approve slides/i })).toBeInTheDocument();
    inReview.unmount();
    vi.unstubAllGlobals();

    stubFetch(readyScript, "script-1", deckFixture({ status: "stale" }));
    const stale = renderPanel();
    await stale.findByText("Welcome");
    expect(stale.queryByRole("button", { name: /approve slides/i })).not.toBeInTheDocument();
    expect(stale.getByText(/no longer current/i)).toBeInTheDocument();
  });

  it("exposes slide deck version history and a Restore action", async () => {
    const current = deckFixture({ id: "deck-2", version: 2, status: "in_review" });
    const older = deckFixture({ id: "deck-1", version: 1, status: "approved", approvedAt: now });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method ?? "GET").toUpperCase();
        if (url.endsWith("/scripts") && method === "GET") {
          return jsonResponse({ versions: readyScript, approvedVersionId: "script-1" });
        }
        if (url.includes("/slides/current")) {
          return jsonResponse({ deck: current });
        }
        if (url.endsWith("/slides") && method === "GET") {
          return jsonResponse({ versions: [current, older], approvedVersionId: "deck-1" });
        }
        return jsonResponse({});
      }),
    );

    renderPanel();
    await screen.findByText("Welcome");

    // Same race as LessonScriptPanel's history test: "Show previous
    // versions" depends on useSlideVersions, a separate query from
    // useCurrentSlideDeck (which is all the preceding findByText waited
    // on) - findByRole polls until that second query has also resolved,
    // rather than asserting on a single tick that may run before it does.
    fireEvent.click(await screen.findByRole("button", { name: /show previous versions/i }));
    expect(screen.getByText("Version 1")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /restore/i })).toBeInTheDocument();
  });

  it("offers Render PowerPoint when no file has been rendered yet, and Download once one has", async () => {
    stubFetch(readyScript, "script-1", deckFixture({ status: "approved", pptxFile: null }));
    const notRendered = renderPanel();
    await notRendered.findByText("Welcome");
    expect(notRendered.getByRole("button", { name: /render powerpoint/i })).toBeInTheDocument();
    expect(notRendered.queryByRole("button", { name: /download \.pptx/i })).not.toBeInTheDocument();
    notRendered.unmount();
    vi.unstubAllGlobals();

    stubFetch(
      readyScript,
      "script-1",
      deckFixture({
        status: "approved",
        pptxFile: { artifactId: "artifact-1", mimeType: "application/vnd.openxmlformats", size: 2048, renderedAt: now },
      }),
    );
    const rendered = renderPanel();
    await rendered.findByText("Welcome");
    expect(rendered.getByRole("button", { name: /re-render powerpoint/i })).toBeInTheDocument();
    expect(rendered.getByRole("button", { name: /download \.pptx/i })).toBeInTheDocument();
  });
});

/**
 * UX-3C.5A.4B.5.6-Fix1 (F44 / D68). A refused deck edit (409 SLIDE_DECK_BASIS_SUPERSEDED) must keep the editor open with the unsaved text, show the server's actionable message, and
 * send no second request on its own; a successful save still leaves edit mode. NOT executed under Vitest in the authoring environment.
 */
describe("LessonSlideDeckPanel - superseded-basis refusal (B5.6 F44)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const readyScript = [scriptVersionFixture({ id: "script-1", version: 1, status: "approved" })];
  const SUPERSEDED_MESSAGE = "This slide deck can no longer be changed because the script it was built from has changed or is no longer approved. Your changes were not saved. Approve a current script and regenerate the slides.";

  function stubWithPatch(patchResponse: () => Response) {
    const calls = { patched: 0 };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method ?? "GET").toUpperCase();
        if (url.includes("/slides/current") && method === "PATCH") {
          calls.patched += 1;
          return patchResponse();
        }
        if (url.endsWith("/scripts") && method === "GET") return jsonResponse({ versions: readyScript, approvedVersionId: "script-1" });
        if (url.includes("/slides/current")) return jsonResponse({ deck: deckFixture() });
        if (url.endsWith("/slides") && method === "GET") return jsonResponse({ versions: [deckFixture()], approvedVersionId: null });
        return jsonResponse({});
      }),
    );
    return calls;
  }

  it("keeps the editor open, preserves the unsaved title and shows the coded 409 message", async () => {
    const calls = stubWithPatch(
      () => ({ ok: false, status: 409, json: async () => ({ error: { message: SUPERSEDED_MESSAGE, code: "SLIDE_DECK_BASIS_SUPERSEDED" } }) }) as Response,
    );
    renderPanel();
    await screen.findByText("Welcome");
    fireEvent.click(screen.getByRole("button", { name: /edit slides/i }));
    fireEvent.change(screen.getByDisplayValue("Welcome"), { target: { value: "My unsaved title" } });
    fireEvent.click(screen.getByRole("button", { name: /save as new version/i }));

    expect(await screen.findByText(/your changes were not saved/i)).toBeInTheDocument();
    expect(calls.patched).toBe(1);
    expect(screen.getByDisplayValue("My unsaved title")).toBeInTheDocument(); // still editing, text preserved
    expect(screen.getByRole("button", { name: /save as new version/i })).toBeInTheDocument();
  });

  it("a successful save still leaves edit mode and shows no error", async () => {
    stubWithPatch(() => jsonResponse({ version: deckFixture({ id: "deck-2", version: 2 }) }));
    renderPanel();
    await screen.findByText("Welcome");
    fireEvent.click(screen.getByRole("button", { name: /edit slides/i }));
    fireEvent.change(screen.getByDisplayValue("Welcome"), { target: { value: "Saved title" } });
    fireEvent.click(screen.getByRole("button", { name: /save as new version/i }));

    await waitFor(() => expect(screen.queryByRole("button", { name: /save as new version/i })).not.toBeInTheDocument());
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});
