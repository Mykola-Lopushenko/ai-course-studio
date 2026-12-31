import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LessonAudioPanel } from "./LessonAudioPanel";
import { getVoicePreviewUrl } from "@/hooks/useVoice";
import type { AudioVersion, ScriptVersion, VoiceCapability, VoiceCatalogEntry } from "@ai-course-builder/shared";

const now = new Date().toISOString();

function renderPanel() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <LessonAudioPanel courseId="course-1" lessonId="lesson-1" />
    </QueryClientProvider>,
  );
}

function jsonResponse(body: unknown, status = 200) {
  return { ok: status < 400, status, json: async () => body } as Response;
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
    content: "narration text",
    sections: [],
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

function voiceEntryFixture(overrides: Partial<VoiceCatalogEntry> = {}): VoiceCatalogEntry {
  return {
    voiceId: "mock-voice-alex",
    name: "Alex (mock)",
    gender: "unspecified",
    description: null,
    category: null,
    accent: null,
    language: "en",
    previewAvailable: true,
    ...overrides,
  };
}

function capabilityFixture(overrides: Partial<VoiceCapability> = {}): VoiceCapability {
  return {
    provider: "mock",
    voices: [
      voiceEntryFixture({ voiceId: "mock-voice-alex", name: "Alex (mock)", gender: "male" }),
      voiceEntryFixture({ voiceId: "mock-voice-jordan", name: "Jordan (mock)", gender: "female" }),
    ],
    controls: [],
    outputFormat: "mp3",
    ...overrides,
  };
}

/**
 * Builds a realistic 20-30+ voice catalog (half female, half male, each
 * with distinct name/accent/category so search/filter tests have
 * something real to narrow against), for the Task 14E catalog-scale
 * tests. Never a hardcoded ElevenLabs id - these are arbitrary fixture
 * ids, matching the "do NOT hardcode 30 ElevenLabs voice IDs" constraint
 * applying to production code, not to this test's own fixtures.
 */
function largeVoiceCatalogFixture(count = 24): VoiceCatalogEntry[] {
  const accents = ["American", "British", "Australian"];
  const categories = ["Narration", "Conversational", "Warm"];
  return Array.from({ length: count }, (_, i) => {
    const gender: VoiceCatalogEntry["gender"] = i % 2 === 0 ? "female" : "male";
    return voiceEntryFixture({
      voiceId: `fixture-voice-${i + 1}`,
      name: `${gender === "female" ? "Female" : "Male"} Voice ${i + 1}`,
      gender,
      accent: accents[i % accents.length],
      category: categories[i % categories.length],
      // Task 14E.2: deliberately always previewable. This fixture is
      // for catalog-scale/search/filter tests, which never deliberately
      // exercise preview availability - it must never silently make the
      // DEFAULT-selected voice (always voices[0], see
      // LessonAudioPanel.tsx's `effectiveVoiceId`) non-previewable.
      // Tests that specifically need a voice with no preview use
      // `nonPreviewableVoice` below instead, explicitly.
      previewAvailable: true,
    });
  });
}

/**
 * Task 14E.2: explicit, unambiguous single-voice fixtures for preview
 * tests, so "this voice is previewable" / "this voice has no preview" /
 * "this voice's gender is unspecified" is a deliberate, visible choice at
 * the call site - never an accident of which voice happens to be first in
 * a large generated catalog.
 */
function previewableFemaleVoiceFixture(overrides: Partial<VoiceCatalogEntry> = {}): VoiceCatalogEntry {
  return voiceEntryFixture({
    voiceId: "preview-female-1",
    name: "Previewable Female Voice",
    gender: "female",
    accent: "American",
    category: "Warm",
    previewAvailable: true,
    ...overrides,
  });
}

function previewableMaleVoiceFixture(overrides: Partial<VoiceCatalogEntry> = {}): VoiceCatalogEntry {
  return voiceEntryFixture({
    voiceId: "preview-male-1",
    name: "Previewable Male Voice",
    gender: "male",
    accent: "British",
    category: "Narration",
    previewAvailable: true,
    ...overrides,
  });
}

function nonPreviewableVoiceFixture(overrides: Partial<VoiceCatalogEntry> = {}): VoiceCatalogEntry {
  return voiceEntryFixture({
    voiceId: "no-preview-1",
    name: "No Preview Voice",
    gender: "female",
    previewAvailable: false,
    ...overrides,
  });
}

function unspecifiedGenderVoiceFixture(overrides: Partial<VoiceCatalogEntry> = {}): VoiceCatalogEntry {
  return voiceEntryFixture({
    voiceId: "unspecified-gender-1",
    name: "Unspecified Gender Voice",
    gender: "unspecified",
    previewAvailable: true,
    ...overrides,
  });
}

function audioVersionFixture(overrides: Partial<AudioVersion> = {}): AudioVersion {
  return {
    id: "audio-1",
    lessonId: "lesson-1",
    courseId: "course-1",
    scriptVersionId: "script-1",
    generationJobId: "job-1",
    version: 1,
    voiceId: "mock-voice-alex",
    voiceSettings: null,
    instructions: null,
    status: "in_review",
    audioFile: { artifactId: "artifact-1", mimeType: "audio/mpeg", size: 2048, durationSeconds: 12, generatedAt: now },
    approvedAt: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

/**
 * Stubs every endpoint LessonAudioPanel (and the generic
 * useStartGeneration/GenerationJobStatus it reuses) reads/writes: the
 * script-versions readiness source, the voice capability catalog, the
 * current/history audio queries, the approve endpoint, and the generic
 * generation quote/job/status endpoints. `job` is mutable so a test can
 * simulate a job transitioning from queued -> running -> succeeded across
 * polls.
 */
function stubFetch(options: {
  scriptVersions: ScriptVersion[];
  approvedScriptVersionId: string | null;
  capability?: VoiceCapability;
  currentAudio?: AudioVersion | null;
  audioHistory?: AudioVersion[];
  job?: Record<string, unknown> | null;
  quoteFails?: boolean;
}) {
  const capability = options.capability ?? capabilityFixture();
  let currentAudio = options.currentAudio ?? null;
  const audioHistory = options.audioHistory ?? (currentAudio ? [currentAudio] : []);
  let job = options.job ?? null;

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();

      if (url.endsWith("/scripts") && method === "GET") {
        return jsonResponse({ versions: options.scriptVersions, approvedVersionId: options.approvedScriptVersionId });
      }
      if (url.endsWith("/voice/capabilities")) {
        return jsonResponse({ capability });
      }
      if (url.includes("/audio/current")) {
        return jsonResponse({ version: currentAudio });
      }
      if (url.endsWith("/audio") && method === "GET") {
        return jsonResponse({ versions: audioHistory, approvedVersionId: null });
      }
      if (url.match(/\/audio\/[^/]+\/approve$/) && method === "POST") {
        currentAudio = { ...(currentAudio as AudioVersion), status: "approved", approvedAt: now };
        return jsonResponse({ version: currentAudio });
      }
      if (url.endsWith("/quotes") && method === "POST") {
        if (options.quoteFails) {
          return jsonResponse({ error: { message: "Could not estimate this generation." } }, 400);
        }
        return jsonResponse({
          quote: { id: "quote-1", workspaceId: "ws-1", courseId: "course-1", stage: "voice", estimatedCredits: 7, costDriversJson: {}, expiresAt: now, createdAt: now },
        }, 201);
      }
      if (url.endsWith("/jobs") && method === "POST") {
        job = { id: "job-1", courseId: "course-1", userId: "user-1", stage: "voice", status: "running", quoteId: "quote-1", idempotencyKey: "key-1", attempt: 1, errorCode: null, errorMessage: null, actualCreditsUsed: null, scriptEditProposal: null, startedAt: now, completedAt: null, createdAt: now };
        return jsonResponse({ job }, 201);
      }
      if (url.includes("/generation/jobs/job-1") && method === "GET") {
        return jsonResponse({ job });
      }
      return jsonResponse({});
    }),
  );
}

describe("LessonAudioPanel - readiness gate and voice catalog", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("locks audio generation when there is no approved (or waived) script", async () => {
    stubFetch({ scriptVersions: [scriptVersionFixture({ status: "in_review" })], approvedScriptVersionId: null });
    renderPanel();
    expect(await screen.findByText(/approve the script above/i)).toBeInTheDocument();
  });

  it("renders the configured provider's voice catalog and exposes no controls for the mock provider", async () => {
    stubFetch({ scriptVersions: [scriptVersionFixture()], approvedScriptVersionId: "script-1" });
    renderPanel();
    await screen.findByText(/no audio generated yet/i);
    // Task 14E.3 fix: "Alex (mock)" is voices[0], and LessonAudioPanel's
    // effectiveVoiceId defaults to voices[0] when nothing has been
    // explicitly selected yet - so it legitimately renders in BOTH the
    // voice list AND the selected-voice summary card, while "Jordan
    // (mock)" (not selected) renders only once. Scope to the voice
    // list, which is what this test actually verifies: the catalog
    // itself renders every voice the capability endpoint returned.
    const list = screen.getByRole("listbox", { name: /voices/i });
    expect(within(list).getByText("Alex (mock)")).toBeInTheDocument();
    expect(within(list).getByText("Jordan (mock)")).toBeInTheDocument();
    expect(screen.queryByText(/voice settings/i)).not.toBeInTheDocument();
  });

  it("defaults to selecting the first voice and shows its details in the selected-voice summary", async () => {
    stubFetch({ scriptVersions: [scriptVersionFixture()], approvedScriptVersionId: "script-1" });
    renderPanel();
    await screen.findByText(/no audio generated yet/i);
    const list = screen.getByRole("listbox", { name: /voices/i });
    expect(within(list).getByText("Alex (mock)").closest("li")).toHaveAttribute("aria-selected", "true");
  });

  it("renders provider-supported numeric/boolean controls only when the capability endpoint reports them", async () => {
    stubFetch({
      scriptVersions: [scriptVersionFixture()],
      approvedScriptVersionId: "script-1",
      capability: capabilityFixture({
        provider: "elevenlabs",
        controls: [{ key: "stability", label: "Stability", kind: "number", min: 0, max: 1, step: 0.05, default: 0.5 }],
      }),
    });
    renderPanel();
    await screen.findByText(/no audio generated yet/i);
    expect(screen.getByText(/voice settings/i)).toBeInTheDocument();
    expect(screen.getByText("Stability")).toBeInTheDocument();
  });
});

// Task 14D regression: the LessonWorkspacePage test suite's generic fetch
// mock returns `{}` for any URL it doesn't specifically recognize -
// including /voice/capabilities - so `capabilityQuery.data` resolves to an
// object that EXISTS but has no `capability` key at all. The panel's own
// `capabilityQuery.data?.capability.voices` previously only guarded `data`
// being undefined, not `capability` itself being absent - `.voices` on
// `undefined` threw, crashing this panel and, since it's rendered inside
// LessonWorkspacePage, every sibling panel (Script/Slides) along with it.
// These tests stub the capability endpoint directly with every malformed/
// absent shape the real app could plausibly hand this component, plus a
// genuine query error, and assert the panel never crashes and never
// fabricates a voice/control that wasn't actually returned.
function stubFetchWithCapabilityResponse(
  capabilityResponse: { status: number; body?: unknown } | "network-error",
) {
  const scriptVersions = [scriptVersionFixture()];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/scripts")) {
        return jsonResponse({ versions: scriptVersions, approvedVersionId: "script-1" });
      }
      if (url.endsWith("/voice/capabilities")) {
        if (capabilityResponse === "network-error") {
          throw new Error("network error");
        }
        return jsonResponse(capabilityResponse.body ?? {}, capabilityResponse.status);
      }
      if (url.includes("/audio/current")) {
        return jsonResponse({ version: null });
      }
      if (url.endsWith("/audio")) {
        return jsonResponse({ versions: [], approvedVersionId: null });
      }
      return jsonResponse({});
    }),
  );
}

describe("LessonAudioPanel - missing/malformed capability data never crashes the panel", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("does not crash when the capability response body is present but has no `capability` key at all", async () => {
    stubFetchWithCapabilityResponse({ status: 200, body: {} });
    renderPanel();
    expect(await screen.findByText(/no audio generated yet/i)).toBeInTheDocument();
    // Never fabricates a voice - degrades to the same "no voices
    // available" state an empty capability already renders correctly.
    expect(screen.getByText(/no voices available/i)).toBeInTheDocument();
    expect(screen.queryByText(/voice settings/i)).not.toBeInTheDocument();
  });

  it("does not crash when `data` itself is undefined (capability query still pending/unset)", async () => {
    stubFetchWithCapabilityResponse({ status: 200, body: undefined as unknown });
    renderPanel();
    expect(await screen.findByText(/no audio generated yet/i)).toBeInTheDocument();
  });

  it("does not crash when capability is present but has no `voices` key", async () => {
    stubFetchWithCapabilityResponse({ status: 200, body: { capability: { provider: "mock", controls: [], outputFormat: "mp3" } } });
    renderPanel();
    expect(await screen.findByText(/no audio generated yet/i)).toBeInTheDocument();
    expect(screen.getByText(/no voices available/i)).toBeInTheDocument();
  });

  it("does not crash when capability is present but has no `controls` key", async () => {
    stubFetchWithCapabilityResponse({
      status: 200,
      body: { capability: { provider: "mock", voices: [{ voiceId: "v1", name: "Voice 1", previewUrl: null, language: "en" }], outputFormat: "mp3" } },
    });
    renderPanel();
    expect(await screen.findByText(/no audio generated yet/i)).toBeInTheDocument();
    // Task 14E.3 fix: with only one voice in the catalog, it is also the
    // default selection (effectiveVoiceId falls back to voices[0]), so
    // "Voice 1" legitimately renders twice - once as the listbox option,
    // once in the selected-voice summary card. An unscoped getByText
    // throws "multiple elements found." Scope to the listbox, the
    // semantic target for "voice data still renders."
    const list = screen.getByRole("listbox", { name: /voices/i });
    expect(within(list).getByText("Voice 1")).toBeInTheDocument();
    // No controls key -> no "Voice settings" section, never a crash.
    expect(screen.queryByText(/voice settings/i)).not.toBeInTheDocument();
  });

  it("does not crash and surfaces a loading state while the capability query is pending", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/scripts")) {
          return jsonResponse({ versions: [scriptVersionFixture()], approvedVersionId: "script-1" });
        }
        if (url.endsWith("/voice/capabilities")) {
          // Never resolves within this test - exercises capabilityQuery.isLoading.
          return new Promise<Response>(() => {});
        }
        return jsonResponse({});
      }),
    );
    const { container } = renderPanel();
    // Loading state renders the shared Skeleton component (animate-pulse),
    // not a crash.
    expect(container.querySelector(".animate-pulse")).not.toBeNull();
  });

  it("does not crash and surfaces an error state when the capability query itself fails", async () => {
    stubFetchWithCapabilityResponse({ status: 500, body: { error: "boom" } });
    renderPanel();
    expect(await screen.findByText(/could not load this lesson's audio/i)).toBeInTheDocument();
  });

  it("does not crash when the capability request rejects outright (network error)", async () => {
    stubFetchWithCapabilityResponse("network-error");
    renderPanel();
    expect(await screen.findByText(/could not load this lesson's audio/i)).toBeInTheDocument();
  });
});

describe("LessonAudioPanel - quote/credit estimate and generate flow", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("shows a backend-computed credit estimate before starting generation, then starts the job on confirm", async () => {
    stubFetch({ scriptVersions: [scriptVersionFixture()], approvedScriptVersionId: "script-1" });
    renderPanel();
    await screen.findByText(/no audio generated yet/i);

    fireEvent.click(screen.getByRole("button", { name: /generate audio/i }));
    expect(await screen.findByText(/estimated cost/i)).toBeInTheDocument();
    expect(screen.getByText(/7 credits/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /confirm & generate/i }));

    // The generic GenerationJobStatus component (reused unchanged) shows
    // the running state with a destructive Cancel button once the job
    // starts - confirming this panel is correctly wired to stage "voice".
    expect(await screen.findByText(/generating audio/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /cancel/i })).toBeInTheDocument();
  });

  it("surfaces a quote-request error without starting a job", async () => {
    stubFetch({ scriptVersions: [scriptVersionFixture()], approvedScriptVersionId: "script-1", quoteFails: true });
    renderPanel();
    await screen.findByText(/no audio generated yet/i);

    fireEvent.click(screen.getByRole("button", { name: /generate audio/i }));
    expect(await screen.findByText(/could not estimate this generation/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /confirm & generate/i })).not.toBeInTheDocument();
  });
});

describe("LessonAudioPanel - generated audio, approval, stale state", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("renders a generated version's player, download button, and Approve action", async () => {
    stubFetch({
      scriptVersions: [scriptVersionFixture()],
      approvedScriptVersionId: "script-1",
      currentAudio: audioVersionFixture(),
    });
    renderPanel();

    expect(await screen.findByText("Version 1")).toBeInTheDocument();
    expect(screen.getByText("in_review")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /download \.mp3/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /approve audio/i })).toBeInTheDocument();
    // Task 14C review finding: merely asserting an <audio> element exists
    // would still pass if its src were empty, undefined, or pointed at the
    // wrong resource. Assert on the actual src value instead - the exact
    // authenticated download URL for THIS version, under THIS course and
    // lesson, not a generic/placeholder path.
    //
    // Task 14E.3 fix: Task 14E added a second, hidden <audio> element
    // (the voice-preview element inside VoiceSelector, rendered earlier
    // in the DOM than this generated-audio player) with no `src`
    // attribute until a preview is actually played. document.querySelector
    // ("audio") - singular - now returns THAT element first, not the
    // generated player, so getAttribute("src") returned null. Scope to
    // the <audio controls> element specifically - the generated player
    // is the only <audio> that carries `controls`; the preview element
    // deliberately does not (it's hidden and driven entirely by JS).
    const audioElements = Array.from(document.querySelectorAll("audio"));
    const audioEl = audioElements.find((el) => el.hasAttribute("controls"));
    expect(audioEl).not.toBeUndefined();
    expect(audioEl?.getAttribute("src")).toMatch(
      /\/api\/courses\/course-1\/lessons\/lesson-1\/audio\/audio-1\/download$/,
    );
  });

  it("hides Approve and shows a stale banner once the version is stale, and never auto-regenerates it", async () => {
    stubFetch({
      scriptVersions: [scriptVersionFixture()],
      approvedScriptVersionId: "script-1",
      currentAudio: audioVersionFixture({ status: "stale" }),
    });
    renderPanel();

    await screen.findByText("Version 1");
    expect(screen.queryByRole("button", { name: /approve audio/i })).not.toBeInTheDocument();
    expect(screen.getByText(/no longer current/i)).toBeInTheDocument();
    // Still offers Regenerate explicitly - staleness is never acted on automatically.
    expect(screen.getByRole("button", { name: /regenerate audio/i })).toBeInTheDocument();
  });

  it("calls the approve endpoint and reflects the approved status", async () => {
    stubFetch({
      scriptVersions: [scriptVersionFixture()],
      approvedScriptVersionId: "script-1",
      currentAudio: audioVersionFixture(),
    });
    renderPanel();
    await screen.findByText("Version 1");

    fireEvent.click(screen.getByRole("button", { name: /approve audio/i }));
    await waitFor(() => expect(screen.getByText("approved")).toBeInTheDocument());
  });
});

// Task 14E, Sections C/D/H/I: the compact 20-30+ voice selector, search,
// gender filters, and free preview. jsdom has no real media pipeline, so
// HTMLMediaElement.play/pause are stubbed per-test the way Testing
// Library recommends for audio/video elements.
describe("LessonAudioPanel - compact voice selector (search, gender filters, selection)", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("renders a 24-voice catalog in a compact scrollable list, not 24 full-size cards, with both genders represented", async () => {
    const voices = largeVoiceCatalogFixture(24);
    stubFetch({
      scriptVersions: [scriptVersionFixture()],
      approvedScriptVersionId: "script-1",
      capability: capabilityFixture({ voices }),
    });
    renderPanel();
    await screen.findByText(/no audio generated yet/i);

    const list = screen.getByRole("listbox", { name: /voices/i });
    expect(within(list).getAllByRole("option")).toHaveLength(24);
    expect(within(list).getByText("Female Voice 1")).toBeInTheDocument();
    expect(within(list).getByText("Male Voice 2")).toBeInTheDocument();
  });

  it("supports more than 30 voices without the architecture capping the list", async () => {
    const voices = largeVoiceCatalogFixture(35);
    stubFetch({
      scriptVersions: [scriptVersionFixture()],
      approvedScriptVersionId: "script-1",
      capability: capabilityFixture({ voices }),
    });
    renderPanel();
    await screen.findByText(/no audio generated yet/i);
    const list = screen.getByRole("listbox", { name: /voices/i });
    expect(within(list).getAllByRole("option")).toHaveLength(35);
  });

  it("filters the voice list by name via the search box", async () => {
    const voices = largeVoiceCatalogFixture(24);
    stubFetch({
      scriptVersions: [scriptVersionFixture()],
      approvedScriptVersionId: "script-1",
      capability: capabilityFixture({ voices }),
    });
    renderPanel();
    await screen.findByText(/no audio generated yet/i);

    fireEvent.change(screen.getByLabelText(/search voices/i), { target: { value: "Voice 1" } });
    const list = screen.getByRole("listbox", { name: /voices/i });
    // "Voice 1" matches "Voice 1", "Voice 10"-"Voice 19" by substring.
    const options = within(list).getAllByRole("option");
    expect(options.length).toBeGreaterThan(0);
    // Task 14E.2 fix: assert against each option's own name text (the
    // dedicated name span), not its full aggregated textContent - an
    // option's textContent also includes its trailing gender Badge text
    // with no separator (e.g. "Female Voice 1" + "Female"), which broke
    // an end-anchored regex for every option. This was a test assertion
    // bug, not a rendering defect.
    expect(options.every((o) => within(o).queryByText(/^(Female|Male) Voice 1\d*$/) !== null)).toBe(true);
  });

  it("shows a 'no voices match' message rather than an empty/broken list when search matches nothing", async () => {
    const voices = largeVoiceCatalogFixture(24);
    stubFetch({
      scriptVersions: [scriptVersionFixture()],
      approvedScriptVersionId: "script-1",
      capability: capabilityFixture({ voices }),
    });
    renderPanel();
    await screen.findByText(/no audio generated yet/i);

    fireEvent.change(screen.getByLabelText(/search voices/i), { target: { value: "nonexistent-voice-xyz" } });
    expect(screen.getByText(/no voices match your search/i)).toBeInTheDocument();
  });

  it("filters to only female voices when the Female chip is selected, and back to all via All", async () => {
    const voices = largeVoiceCatalogFixture(24);
    stubFetch({
      scriptVersions: [scriptVersionFixture()],
      approvedScriptVersionId: "script-1",
      capability: capabilityFixture({ voices }),
    });
    renderPanel();
    await screen.findByText(/no audio generated yet/i);

    fireEvent.click(screen.getByRole("button", { name: "Female" }));
    let list = screen.getByRole("listbox", { name: /voices/i });
    let options = within(list).getAllByRole("option");
    expect(options).toHaveLength(12);
    expect(options.every((o) => o.textContent?.includes("Female"))).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Male" }));
    list = screen.getByRole("listbox", { name: /voices/i });
    options = within(list).getAllByRole("option");
    expect(options).toHaveLength(12);
    expect(options.every((o) => o.textContent?.includes("Male"))).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "All" }));
    list = screen.getByRole("listbox", { name: /voices/i });
    expect(within(list).getAllByRole("option")).toHaveLength(24);
  });

  it("does not render gender filter chips at all when every voice has unspecified gender (never fabricates gender)", async () => {
    const voices = Array.from({ length: 5 }, (_, i) =>
      unspecifiedGenderVoiceFixture({ voiceId: `unk-${i}`, name: `Unknown Gender Voice ${i}` }),
    );
    stubFetch({
      scriptVersions: [scriptVersionFixture()],
      approvedScriptVersionId: "script-1",
      capability: capabilityFixture({ voices }),
    });
    renderPanel();
    await screen.findByText(/no audio generated yet/i);

    expect(screen.queryByRole("group", { name: /filter voices by gender/i })).not.toBeInTheDocument();
    // The rows themselves never show a fabricated gender badge either.
    expect(screen.queryByText("Female")).not.toBeInTheDocument();
    expect(screen.queryByText("Male")).not.toBeInTheDocument();
  });

  it("updates the selected-voice summary when a different row is clicked, and keeps the selection visually obvious", async () => {
    const voices = largeVoiceCatalogFixture(24);
    stubFetch({
      scriptVersions: [scriptVersionFixture()],
      approvedScriptVersionId: "script-1",
      capability: capabilityFixture({ voices }),
    });
    renderPanel();
    await screen.findByText(/no audio generated yet/i);

    const list = screen.getByRole("listbox", { name: /voices/i });
    fireEvent.click(within(list).getByText("Male Voice 2"));

    expect(within(list).getByText("Male Voice 2").closest("li")).toHaveAttribute("aria-selected", "true");
    // The "selected voice" summary card (outside the list) now reflects it.
    const summaries = screen.getAllByText("Male Voice 2");
    expect(summaries.length).toBeGreaterThanOrEqual(2);
  });

  it("supports ArrowDown/ArrowUp keyboard navigation on the voice listbox", async () => {
    const voices = largeVoiceCatalogFixture(4);
    stubFetch({
      scriptVersions: [scriptVersionFixture()],
      approvedScriptVersionId: "script-1",
      capability: capabilityFixture({ voices }),
    });
    renderPanel();
    await screen.findByText(/no audio generated yet/i);

    const list = screen.getByRole("listbox", { name: /voices/i });
    expect(within(list).getByText("Female Voice 1").closest("li")).toHaveAttribute("aria-selected", "true");

    fireEvent.keyDown(list, { key: "ArrowDown" });
    expect(within(list).getByText("Male Voice 2").closest("li")).toHaveAttribute("aria-selected", "true");

    fireEvent.keyDown(list, { key: "ArrowUp" });
    expect(within(list).getByText("Female Voice 1").closest("li")).toHaveAttribute("aria-selected", "true");
  });
});

describe("LessonAudioPanel - free voice preview", () => {
  const originalPlay = window.HTMLMediaElement.prototype.play;
  const originalPause = window.HTMLMediaElement.prototype.pause;

  afterEach(() => {
    vi.unstubAllGlobals();
    window.HTMLMediaElement.prototype.play = originalPlay;
    window.HTMLMediaElement.prototype.pause = originalPause;
  });

  function stubMediaPlayback(playImpl: () => Promise<void> = () => Promise.resolve()) {
    window.HTMLMediaElement.prototype.play = vi.fn(playImpl) as unknown as typeof window.HTMLMediaElement.prototype.play;
    window.HTMLMediaElement.prototype.pause = vi.fn();
  }

  it("plays a preview for the selected voice when 'Preview voice' is clicked, then shows Stop", async () => {
    stubMediaPlayback();
    stubFetch({
      scriptVersions: [scriptVersionFixture()],
      approvedScriptVersionId: "script-1",
      capability: capabilityFixture({ voices: [previewableFemaleVoiceFixture()] }),
    });
    renderPanel();
    await screen.findByText(/no audio generated yet/i);

    const previewButton = screen.getByRole("button", { name: /preview voice/i });
    fireEvent.click(previewButton);

    expect(await screen.findByRole("button", { name: /stop preview/i })).toBeInTheDocument();
    expect(window.HTMLMediaElement.prototype.play).toHaveBeenCalledTimes(1);
  });

  // Task 14E.4, Section 7: clicking Preview must point the shared
  // <audio> element at THIS voice's actual preview endpoint before
  // play() is called - a real browser's play() call does nothing
  // audible if `src` was never set (or pointed at the wrong voice).
  it("assigns the correct preview URL to the audio element's src before calling play()", async () => {
    stubMediaPlayback();
    const voice = previewableFemaleVoiceFixture({ voiceId: "preview-voice-xyz" });
    stubFetch({
      scriptVersions: [scriptVersionFixture()],
      approvedScriptVersionId: "script-1",
      capability: capabilityFixture({ voices: [voice] }),
    });
    renderPanel();
    await screen.findByText(/no audio generated yet/i);

    fireEvent.click(screen.getByRole("button", { name: /preview voice/i }));
    await screen.findByRole("button", { name: /stop preview/i });

    const audioEl = document.querySelector("audio");
    expect(audioEl).not.toBeNull();
    expect(audioEl?.getAttribute("src")).toBe(getVoicePreviewUrl("preview-voice-xyz"));
  });

  // Task 14E.4, Section 7: when playback finishes naturally (the
  // browser's `ended` event), the button must return to "Preview
  // voice" on its own - not get stuck showing "Stop preview" for audio
  // that has already finished.
  it("restores 'Preview voice' when the audio element fires its native ended event", async () => {
    stubMediaPlayback();
    stubFetch({
      scriptVersions: [scriptVersionFixture()],
      approvedScriptVersionId: "script-1",
      capability: capabilityFixture({ voices: [previewableFemaleVoiceFixture()] }),
    });
    renderPanel();
    await screen.findByText(/no audio generated yet/i);

    fireEvent.click(screen.getByRole("button", { name: /preview voice/i }));
    await screen.findByRole("button", { name: /stop preview/i });

    const audioEl = document.querySelector("audio") as HTMLAudioElement;
    fireEvent(audioEl, new Event("ended"));

    expect(await screen.findByRole("button", { name: /preview voice/i })).toBeInTheDocument();
  });

  it("stops the preview and returns to 'Preview voice' when clicked again (toggle, not a duplicate request)", async () => {
    stubMediaPlayback();
    stubFetch({
      scriptVersions: [scriptVersionFixture()],
      approvedScriptVersionId: "script-1",
      capability: capabilityFixture({ voices: [previewableFemaleVoiceFixture()] }),
    });
    renderPanel();
    await screen.findByText(/no audio generated yet/i);

    fireEvent.click(screen.getByRole("button", { name: /preview voice/i }));
    const stopButton = await screen.findByRole("button", { name: /stop preview/i });
    fireEvent.click(stopButton);

    expect(await screen.findByRole("button", { name: /preview voice/i })).toBeInTheDocument();
    expect(window.HTMLMediaElement.prototype.pause).toHaveBeenCalledTimes(1);
    // Only one play() call total - toggling off never issued a second request.
    expect(window.HTMLMediaElement.prototype.play).toHaveBeenCalledTimes(1);
  });

  it("switching to a different voice stops the previous preview rather than overlapping playback", async () => {
    stubMediaPlayback();
    // Task 14E.2 fix: explicitly two previewable voices, rather than
    // relying on whichever voice a large generated catalog happens to
    // place first (which previously was NOT previewable, so the
    // "Preview voice" button this test clicks didn't even exist - see
    // the 14E.2 report for the exact symptom this produced).
    const voices = [previewableFemaleVoiceFixture(), previewableMaleVoiceFixture()];
    stubFetch({
      scriptVersions: [scriptVersionFixture()],
      approvedScriptVersionId: "script-1",
      capability: capabilityFixture({ voices }),
    });
    renderPanel();
    await screen.findByText(/no audio generated yet/i);

    fireEvent.click(screen.getByRole("button", { name: /preview voice/i }));
    await screen.findByRole("button", { name: /stop preview/i });

    const list = screen.getByRole("listbox", { name: /voices/i });
    fireEvent.click(within(list).getByText("Previewable Male Voice"));

    expect(window.HTMLMediaElement.prototype.pause).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: /preview voice/i })).toBeInTheDocument();
  });

  it("shows a user-friendly error when preview playback fails, without affecting the Generate audio flow", async () => {
    stubMediaPlayback(() => Promise.reject(new Error("playback blocked")));
    stubFetch({
      scriptVersions: [scriptVersionFixture()],
      approvedScriptVersionId: "script-1",
      capability: capabilityFixture({ voices: [previewableFemaleVoiceFixture()] }),
    });
    renderPanel();
    await screen.findByText(/no audio generated yet/i);

    fireEvent.click(screen.getByRole("button", { name: /preview voice/i }));
    expect(await screen.findByText(/could not play a preview for this voice/i)).toBeInTheDocument();
    // Preview failure never disables or breaks the real generation button.
    expect(screen.getByRole("button", { name: /generate audio/i })).toBeEnabled();
  });

  it("shows 'No preview available for this voice' instead of a Preview button when the catalog entry has no preview", async () => {
    stubFetch({
      scriptVersions: [scriptVersionFixture()],
      approvedScriptVersionId: "script-1",
      capability: capabilityFixture({ voices: [nonPreviewableVoiceFixture()] }),
    });
    renderPanel();
    await screen.findByText(/no audio generated yet/i);

    expect(screen.getByText(/no preview available for this voice/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /preview voice/i })).not.toBeInTheDocument();
  });

  it("does not create a quote/job merely from previewing a voice, and the real Generate/quote flow still works afterward", async () => {
    stubMediaPlayback();
    let jobsPostCount = 0;
    const voices = [previewableFemaleVoiceFixture()];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method ?? "GET").toUpperCase();
        if (url.endsWith("/scripts")) {
          return jsonResponse({ versions: [scriptVersionFixture()], approvedVersionId: "script-1" });
        }
        if (url.endsWith("/voice/capabilities")) {
          return jsonResponse({ capability: { provider: "mock", voices, controls: [], outputFormat: "mp3" } });
        }
        if (url.includes("/audio/current")) return jsonResponse({ version: null });
        if (url.endsWith("/audio") && method === "GET") return jsonResponse({ versions: [], approvedVersionId: null });
        if (url.includes("/voice/voices/") && url.endsWith("/preview")) {
          jobsPostCount += 0; // preview hit, never a job
          return { ok: true, status: 200, json: async () => ({}) } as Response;
        }
        if (url.endsWith("/quotes") && method === "POST") {
          return jsonResponse(
            { quote: { id: "quote-1", workspaceId: "ws-1", courseId: "course-1", stage: "voice", estimatedCredits: 7, costDriversJson: {}, expiresAt: now, createdAt: now } },
            201,
          );
        }
        if (url.endsWith("/jobs") && method === "POST") {
          jobsPostCount += 1;
          return jsonResponse(
            { job: { id: "job-1", courseId: "course-1", userId: "user-1", stage: "voice", status: "running", quoteId: "quote-1", idempotencyKey: "key-1", attempt: 1, errorCode: null, errorMessage: null, actualCreditsUsed: null, scriptEditProposal: null, startedAt: now, completedAt: null, createdAt: now } },
            201,
          );
        }
        if (url.includes("/generation/jobs/job-1")) {
          return jsonResponse({ job: { id: "job-1", status: "running" } });
        }
        return jsonResponse({});
      }),
    );
    renderPanel();
    await screen.findByText(/no audio generated yet/i);

    fireEvent.click(screen.getByRole("button", { name: /preview voice/i }));
    await screen.findByRole("button", { name: /stop preview/i });
    expect(jobsPostCount).toBe(0);

    fireEvent.click(screen.getByRole("button", { name: /generate audio/i }));
    expect(await screen.findByText(/estimated cost/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /confirm & generate/i }));
    expect(await screen.findByText(/generating audio/i)).toBeInTheDocument();
    expect(jobsPostCount).toBe(1);
  });
});
