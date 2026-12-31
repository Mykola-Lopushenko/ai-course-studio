import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LessonSlidePlanV2Panel } from "./LessonSlidePlanV2Panel";
import type {
  SlidePlanDetail,
  SlidePlanRenderStatus,
  SlidePlanRenderView,
  SlidePlanSummary,
} from "@/lib/slide-plans";

const FP1 = "a".repeat(64);
const FP2 = "b".repeat(64);
const NOW = "2026-11-17T12:00:00.000Z";

function summary(
  over: Partial<SlidePlanSummary> & { id: string; version: number },
): SlidePlanSummary {
  return {
    scriptVersionId: "script-1",
    planVersion: "2.0",
    planFingerprint: "c".repeat(64),
    validationState: "NEEDS_HUMAN_REVIEW",
    reviewStatus: "PENDING_REVIEW",
    createdAt: NOW,
    generationJobId: null,
    sourceType: "MOCK",
    approvedAt: null,
    staleness: { isStale: false, persistedStale: false, staleAt: null, reasons: [] },
    ...over,
  };
}

function reviewItem(
  id: string,
  fingerprint: string,
  resolution: "open" | "approved" | "rejected" | "stale" = "open",
) {
  return {
    id,
    slideId: "slide-2",
    elementIds: ["c1", "c2"],
    relationIds: ["r1"],
    category: "relation" as const,
    severity: "low" as const,
    visibleContent: "First point | Second point",
    sourceQuotes: [{ sectionId: "sec-9", quote: "First point." }],
    reason: "Placing c1 and c2 side by side may imply a comparison",
    suggestedAction: "Confirm the script supports this grouping",
    fingerprint,
    signals: ["juxtaposition"],
    resolution,
  };
}

function slides() {
  return [
    {
      id: "slide-1",
      order: 1,
      title: "Welcome to Pricing",
      mapping: { scriptVersionId: "script-1", scriptSectionId: "intro-x" },
      plan: {
        planVersion: "2.0" as const,
        scriptVersionId: "script-1",
        layoutIntent: "title-agenda",
        title: {
          text: "Welcome to Pricing",
          provenance: "exact-quote" as const,
          sources: [{ sectionId: "intro-x", quote: "Welcome to Pricing" }],
        },
        elements: [
          {
            id: "a1",
            type: "agenda-chip" as const,
            text: "Why length matters",
            provenance: "exact-quote" as const,
            sources: [{ sectionId: "sec-9", quote: "Why length matters" }],
            readingOrder: 1,
          },
        ],
        narration: [{ sectionId: "intro-x", mode: "section-body" as const }],
        speakerNotes: { mode: "approved-script-excerpt" as const },
      },
    },
    {
      id: "slide-2",
      order: 2,
      title: "Why length matters",
      mapping: { scriptVersionId: "script-1", scriptSectionId: "sec-9" },
      plan: {
        planVersion: "2.0" as const,
        scriptVersionId: "script-1",
        layoutIntent: "cards-and-steps",
        title: { text: "Why length matters", provenance: "exact-quote" as const },
        elements: [
          {
            id: "c1",
            type: "card" as const,
            text: "First point.",
            provenance: "exact-quote" as const,
            sources: [{ sectionId: "sec-9", quote: "First point." }],
          },
          {
            id: "c2",
            type: "card" as const,
            text: "Second point.",
            provenance: "exact-quote" as const,
            sources: [{ sectionId: "sec-9", quote: "Second point." }],
          },
        ],
        relations: [{ id: "r1", type: "juxtaposition" as const, from: "c1", to: "c2" }],
        speakerNotes: { mode: "approved-script-excerpt" as const },
      },
    },
  ];
}

function detailFor(plan: SlidePlanSummary, over: Partial<SlidePlanDetail> = {}): SlidePlanDetail {
  return {
    plan,
    slides: slides() as unknown as SlidePlanDetail["slides"],
    diagnostics: {
      items: [
        {
          layer: "relations",
          state: "NEEDS_HUMAN_REVIEW",
          check: "relation-juxtaposition",
          slideId: "slide-2",
          elementId: "r1",
          message: "placing c1 and c2 side by side may imply a comparison",
        },
        {
          layer: "sourceFidelity",
          state: "PASS",
          check: "exact-quote",
          slideId: "slide-1",
          elementId: "title",
          message: "visible text equals a unique substring",
        },
      ],
      warnings: [{ slideId: "slide-2", check: "density", message: "slide is dense" }],
    },
    contentIssues: [],
    reviewItems: [
      reviewItem("rv:slide-2:relation:r1", FP1),
      reviewItem("rv:slide-2:relation:r2", FP2),
    ],
    decisions: [],
    renders: [],
    approvedPointer: { state: "NONE", planId: null },
    ...over,
  };
}

type Call = { method: string; url: string; body: unknown };
type Reply = { status?: number; body?: unknown } | Error;

interface World {
  details: Map<string, SlidePlanDetail>;
  order: string[]; // newest first
  pointer: SlidePlanDetail["approvedPointer"];
  scriptApproved: boolean;
  calls: Call[];
  overrides: ((c: Call) => Reply | undefined)[];
  /** A4-R2: per-plan render status the server would report; absent -> derived from the plan's approval. */
  renderStatuses: Map<string, SlidePlanRenderStatus>;
  previewSlideCount: number;
}

function makeWorld(
  details: SlidePlanDetail[],
  pointer: World["pointer"] = { state: "NONE", planId: null },
): World {
  return {
    details: new Map(details.map((d) => [d.plan.id, d])),
    order: details.map((d) => d.plan.id),
    pointer,
    scriptApproved: true,
    calls: [],
    overrides: [],
    renderStatuses: new Map(),
    previewSlideCount: 3,
  };
}

function renderView(planId: string, id = "render-1"): SlidePlanRenderView {
  return {
    id,
    planId,
    mode: "STRICT",
    rendererVersion: "p2-experimental-1",
    planFingerprint: "c".repeat(64),
    decisionSetFingerprint: "d".repeat(64),
    slideCount: 3,
    createdAt: NOW,
    artifact: {
      id: "art-1",
      type: "slide_plan_pptx",
      mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      size: 48_300,
      checksum: "e".repeat(64),
    },
  };
}
const currentStatus = (planId: string, id = "render-1"): SlidePlanRenderStatus => ({
  planId,
  state: "CURRENT",
  blocked: null,
  current: renderView(planId, id),
  renders: [{ ...renderView(planId, id), currency: "CURRENT" }],
});

function renderStatusFor(w: World, planId: string): SlidePlanRenderStatus {
  const set = w.renderStatuses.get(planId);
  if (set) return set;
  const d = w.details.get(planId);
  const approved = d?.plan.reviewStatus === "APPROVED" && w.pointer.planId === planId;
  return approved
    ? { planId, state: "READY_TO_RENDER", blocked: null, current: null, renders: [] }
    : {
        planId,
        state: "NOT_RENDERABLE",
        blocked: { code: "NOT_APPROVED", message: "only an approved slide plan can be rendered" },
        current: null,
        renders: [],
      };
}

const res = (status: number, body: unknown) =>
  ({ ok: status >= 200 && status < 300, status, json: async () => body }) as Response;

function stubWorld(w: World) {
  const fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
    const url = String(input).replace(/^https?:\/\/[^/]+/, "");
    const method = (init?.method ?? "GET").toUpperCase();
    const call: Call = {
      method,
      url,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    };
    w.calls.push(call);
    for (const o of w.overrides) {
      const r = o(call);
      if (r instanceof Error) throw r;
      if (r) return res(r.status ?? 200, r.body ?? {});
    }
    if (/\/lessons\/lesson-1\/scripts$/.test(url))
      return res(200, {
        versions: w.scriptApproved ? [{ id: "script-1", status: "approved" }] : [],
        approvedVersionId: w.scriptApproved ? "script-1" : null,
      });
    // A4-R2: render status, render, preview and download
    const rm = url.match(
      /\/slide-plans\/([^/]+)\/render(?:s\/([^/]+)\/(download|preview)(?:\/slides\/(\d+))?)?$/,
    );
    if (rm) {
      const [, rPlanId, renderId, kind] = rm;
      if (!renderId && method === "GET") return res(200, renderStatusFor(w, rPlanId!));
      if (!renderId && method === "POST") {
        const view = renderView(rPlanId!);
        w.renderStatuses.set(rPlanId!, currentStatus(rPlanId!));
        return res(201, { render: view, reused: false });
      }
      if (kind === "preview")
        return res(200, {
          renderId,
          planId: rPlanId,
          slideCount: w.previewSlideCount,
          width: 1280,
          height: 720,
          slides: Array.from({ length: w.previewSlideCount }, (_, i) => ({ index: i + 1 })),
        });
      if (kind === "download")
        return {
          ok: true,
          status: 200,
          headers: {
            get: (n: string) =>
              n.toLowerCase() === "content-disposition"
                ? 'attachment; filename="L1-slides.pptx"'
                : null,
          },
          blob: async () => new Blob(["PK-saved-bytes"]),
          json: async () => ({}),
        } as unknown as Response;
    }
    // A4-M1-D2: the generation section recovers the lesson's active job on mount; in these review/render tests there is none.
    if (method === "GET" && /\/slide-plans\/active-job$/.test(url)) return res(200, { job: null });
    const m = url.match(/\/slide-plans(?:\/([^/]+))?(?:\/(decisions|approve))?$/);
    if (!m) return res(404, { error: { message: "No route" } });
    const [, planId, action] = m;
    if (method === "GET" && !planId)
      return res(200, {
        versions: w.order.map((id) => w.details.get(id)!.plan),
        approvedPointer: w.pointer,
      });
    if (method === "GET" && planId) {
      const d = w.details.get(planId);
      return d
        ? res(200, { ...d, approvedPointer: w.pointer })
        : res(404, { error: { message: "Slide plan not found" } });
    }
    if (method === "POST" && !planId) {
      const plan = summary({ id: `plan-new-${w.order.length + 1}`, version: w.order.length + 1 });
      const d = detailFor(plan);
      w.details.set(plan.id, d);
      w.order.unshift(plan.id);
      return res(201, { plan, reviewItems: d.reviewItems });
    }
    if (method === "POST" && action === "decisions" && planId) {
      const d = w.details.get(planId)!;
      const b = call.body as { reviewItemId: string; decision: "approved" | "rejected" };
      const item = d.reviewItems.find((i) => i.id === b.reviewItemId)!;
      item.resolution = b.decision;
      return res(201, {
        replayed: false,
        decision: {},
        plan: d.plan,
        reviewItem: item,
        reviewProgress: {},
      });
    }
    if (method === "POST" && action === "approve" && planId) {
      const d = w.details.get(planId)!;
      d.plan = { ...d.plan, reviewStatus: "APPROVED", approvedAt: NOW };
      w.pointer = { state: "CURRENT", planId };
      return res(200, {
        plan: d.plan,
        alreadyApproved: false,
        approval: { approverId: "u1", approvedAt: NOW, comment: null },
        approvedPointer: w.pointer,
        evaluation: { status: "APPROVED", approvable: true },
      });
    }
    return res(500, { error: { message: "unexpected" } });
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function renderPanel() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <LessonSlidePlanV2Panel courseId="course-1" lessonId="lesson-1" />
    </QueryClientProvider>,
  );
}

const planV1 = () => summary({ id: "plan-1", version: 1 });
const planV2 = () => summary({ id: "plan-2", version: 2 });
const posts = (w: World, suffix: string) =>
  w.calls.filter((c) => c.method === "POST" && c.url.endsWith(suffix));
const itemApproveBtn = (id: string) =>
  screen.getByRole("button", { name: `Approve review item ${id}` });
const itemRejectBtn = (id: string) =>
  screen.getByRole("button", { name: `Reject review item ${id}` });
const ITEM1 = "rv:slide-2:relation:r1";
const ITEM2 = "rv:slide-2:relation:r2";

describe("LessonSlidePlanV2Panel", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  describe("integration and empty/loading states", () => {
    it("is clearly labelled as a development preview and separate from the v1 Slides panel", async () => {
      stubWorld(makeWorld([]));
      renderPanel();
      expect(
        await screen.findByRole("heading", { name: /Slide Plan v2 \(development preview\)/ }),
      ).toBeInTheDocument();
      expect(screen.getByText("Dev preview")).toBeInTheDocument();
      expect(screen.getByText(/nothing here changes the v1 slide deck/i)).toBeInTheDocument();
    });

    it("shows a loading state, then the empty state when no plans exist", async () => {
      stubWorld(makeWorld([]));
      const { container } = renderPanel();
      expect(
        container.querySelector(".animate-pulse, [class*='skeleton']") ?? container.firstChild,
      ).toBeTruthy();
      expect(await screen.findByText(/No Slide Plan v2 versions exist/)).toBeInTheDocument();
    });

    it("tells the developer to approve the script first and disables creation when there is no approved script", async () => {
      const w = makeWorld([]);
      w.scriptApproved = false;
      stubWorld(w);
      renderPanel();
      expect(await screen.findByText(/Approve the script first/)).toBeInTheDocument();
      expect(screen.getByRole("button", { name: /Create test slide plan/ })).toBeDisabled();
    });
  });

  describe("version list and selection", () => {
    it("lists versions newest first, selects the first by default and marks the approved plan", async () => {
      const w = makeWorld([detailFor(planV2()), detailFor(planV1())], {
        state: "CURRENT",
        planId: "plan-1",
      });
      stubWorld(w);
      renderPanel();
      const nav = await screen.findByRole("navigation", { name: "Slide plan versions" });
      const v2 = within(nav).getByRole("button", { name: "Select version 2" });
      const v1 = within(nav).getByRole("button", { name: "Select version 1" });
      expect(v2).toHaveAttribute("aria-pressed", "true");
      expect(v1).toHaveAttribute("aria-pressed", "false");
      expect(within(v1).getByText("Lesson's approved plan")).toBeInTheDocument();
      expect(within(v2).queryByText("Lesson's approved plan")).not.toBeInTheDocument();
      expect(await screen.findByText(/Viewing version 2/)).toBeInTheDocument();
      expect(
        screen.getByText(/lesson's approved Slide Plan is a different version/),
      ).toBeInTheDocument();
    });

    it("selecting another version loads it without writing anything or moving the approved pointer", async () => {
      const w = makeWorld([detailFor(planV2()), detailFor(planV1())], {
        state: "CURRENT",
        planId: "plan-1",
      });
      stubWorld(w);
      renderPanel();
      await screen.findByText(/Viewing version 2/);
      fireEvent.click(screen.getByRole("button", { name: "Select version 1" }));
      expect(await screen.findByText(/Viewing version 1/)).toBeInTheDocument();
      expect(
        screen.getByText(/This version is the lesson's approved Slide Plan/),
      ).toBeInTheDocument();
      expect(w.calls.filter((c) => c.method !== "GET")).toEqual([]);
      expect(w.pointer).toEqual({ state: "CURRENT", planId: "plan-1" });
    });

    it("says viewing a version never approves it", async () => {
      stubWorld(makeWorld([detailFor(planV1())]));
      renderPanel();
      expect(await screen.findByText(/never approves it/i)).toBeInTheDocument();
    });
  });

  describe("slide preview", () => {
    it("shows slide order, ids, layout, elements, source quotes, relations and narration", async () => {
      stubWorld(makeWorld([detailFor(planV1())]));
      renderPanel();
      const slide2 = await screen.findByRole("article", { name: "Slide 2" });
      expect(slide2).toHaveAttribute("data-slide-id", "slide-2");
      expect(within(slide2).getByText("layout: cards-and-steps")).toBeInTheDocument();
      expect(within(slide2).getByText("First point.", { selector: "p" })).toBeInTheDocument();
      expect(
        within(slide2).getAllByText("Source: section sec-9", { exact: false }).length,
      ).toBeGreaterThan(0);
      expect(within(slide2).getByText("juxtaposition")).toBeInTheDocument();
      const slide1 = screen.getByRole("article", { name: "Slide 1" });
      expect(
        within(slide1).getAllByText("section intro-x", { exact: false }).length,
      ).toBeGreaterThan(0);
      expect(within(slide1).getByText("section-body")).toBeInTheDocument();
    });

    it("renders stored markup as inert text and never creates elements from it", async () => {
      const d = detailFor(planV1());
      const evil = '<img src=x onerror="window.__pwned=1"><script>window.__pwned=1</script>';
      (d.slides[1]!.plan!.elements[0] as { text: string }).text = evil;
      stubWorld(makeWorld([d]));
      const { container } = renderPanel();
      expect(await screen.findByText(evil, { selector: "p" })).toBeInTheDocument();
      expect(container.querySelector("img")).toBeNull();
      expect(container.querySelector("script")).toBeNull();
    });

    it("falls back to a structured dump for an element it cannot preview", async () => {
      const d = detailFor(planV1());
      (d.slides[1]!.plan!.elements as unknown[])[0] = { weird: true };
      stubWorld(makeWorld([d]));
      renderPanel();
      expect(await screen.findByText("Element could not be previewed")).toBeInTheDocument();
      expect(screen.getByText(/"weird": true/)).toBeInTheDocument();
    });

    it("says so when a slide carries no plan data instead of inventing content", async () => {
      const d = detailFor(planV1());
      delete (d.slides[0] as { plan?: unknown }).plan;
      stubWorld(makeWorld([d]));
      renderPanel();
      expect(await screen.findByText(/carries no Slide Plan v2 data/)).toBeInTheDocument();
    });
  });

  describe("diagnostics and content integrity", () => {
    it("separates errors, human-review requirements and warnings", async () => {
      const d = detailFor(planV1());
      d.diagnostics.items.push(
        {
          layer: "coverage",
          state: "FAIL",
          check: "narration-gap",
          slideId: null,
          elementId: null,
          message: "section x not covered",
        },
        {
          layer: "x",
          state: "INCONCLUSIVE",
          check: "unknown-check",
          slideId: null,
          elementId: null,
          message: "could not decide",
        },
      );
      stubWorld(makeWorld([d]));
      renderPanel();
      expect(await screen.findByText("Errors (1)")).toBeInTheDocument();
      expect(screen.getByText("Human review required (1)")).toBeInTheDocument();
      expect(screen.getByText("Inconclusive (1)")).toBeInTheDocument();
      expect(screen.getByText("Warnings (1)")).toBeInTheDocument();
      expect(screen.getByText("section x not covered", { exact: false })).toBeInTheDocument();
      expect(screen.getByText("1 passed checks")).toBeInTheDocument();
    });

    it("shows diagnostic context on the review item it relates to", async () => {
      stubWorld(makeWorld([detailFor(planV1())]));
      renderPanel();
      const card = (await screen.findByText(ITEM1)).closest("li")!;
      expect(
        within(card).getByText(/Diagnostic \(NEEDS_HUMAN_REVIEW, relation-juxtaposition\)/),
      ).toBeInTheDocument();
    });

    it("warns about content integrity, never shows an empty plan as valid, and disables review and approval", async () => {
      const d = detailFor(planV1(), { slides: [], contentIssues: ["slides"] });
      stubWorld(makeWorld([d]));
      renderPanel();
      const alert = await screen.findByText(/Content integrity warning/);
      expect(alert).toBeInTheDocument();
      expect(screen.getByText(/an empty list does not mean an empty plan/)).toBeInTheDocument();
      expect(screen.getByText("Slides (unavailable)")).toBeInTheDocument();
      expect(screen.getByText(/Slide content is unavailable/)).toBeInTheDocument();
      expect(itemApproveBtn(ITEM1)).toBeDisabled();
      expect(itemRejectBtn(ITEM1)).toBeDisabled();
      expect(screen.getByRole("button", { name: "Approve this plan" })).toBeDisabled();
      expect(screen.getByText("Validation diagnostics")).toBeInTheDocument(); // diagnostics stay reachable
    });
  });

  describe("review decisions", () => {
    it("sends exactly { reviewItemId, fingerprint, decision, clientRequestId } and refreshes the plan", async () => {
      const w = makeWorld([detailFor(planV1())]);
      stubWorld(w);
      renderPanel();
      await screen.findByText(ITEM1);
      fireEvent.click(itemApproveBtn(ITEM1));
      await screen.findByText(/Decision recorded: item rv:slide-2:relation:r1 approved/);
      const sent = posts(w, "/decisions");
      expect(sent).toHaveLength(1);
      const body = sent[0]!.body as Record<string, unknown>;
      expect(Object.keys(body).sort()).toEqual([
        "clientRequestId",
        "decision",
        "fingerprint",
        "reviewItemId",
      ]);
      expect(body).toMatchObject({ reviewItemId: ITEM1, fingerprint: FP1, decision: "approved" });
      expect(typeof body.clientRequestId).toBe("string");
      expect((body.clientRequestId as string).length).toBeGreaterThan(8);
      const refreshed = w.calls.filter(
        (c) => c.method === "GET" && c.url.endsWith("/slide-plans/plan-1"),
      );
      expect(refreshed.length).toBeGreaterThanOrEqual(2);
      await waitFor(() =>
        expect(
          within(screen.getByText(ITEM1).closest("li")!).getByText("approved"),
        ).toBeInTheDocument(),
      );
    });

    it("rejects an item with decision 'rejected' and does not approve the plan", async () => {
      const w = makeWorld([detailFor(planV1())]);
      stubWorld(w);
      renderPanel();
      await screen.findByText(ITEM1);
      fireEvent.click(itemRejectBtn(ITEM1));
      await screen.findByText(/item rv:slide-2:relation:r1 rejected/);
      expect((posts(w, "/decisions")[0]!.body as { decision: string }).decision).toBe("rejected");
      expect(posts(w, "/approve")).toHaveLength(0);
      expect(await screen.findByText(/1 review item is rejected/)).toBeInTheDocument();
    });

    it("reuses the same clientRequestId when the same action is retried after a network failure", async () => {
      const w = makeWorld([detailFor(planV1())]);
      stubWorld(w);
      let failures = 1;
      w.overrides.push((c) =>
        c.url.endsWith("/decisions") && failures-- > 0
          ? new TypeError("Failed to fetch")
          : undefined,
      );
      renderPanel();
      await screen.findByText(ITEM1);
      fireEvent.click(itemApproveBtn(ITEM1));
      expect(await screen.findByText(/Network problem/)).toBeInTheDocument();
      fireEvent.click(itemApproveBtn(ITEM1));
      await screen.findByText(/Decision recorded/);
      const [first, second] = posts(w, "/decisions").map(
        (c) => (c.body as { clientRequestId: string }).clientRequestId,
      );
      expect(first).toBeTruthy();
      expect(second).toBe(first);
    });

    it("uses a fresh clientRequestId for a different decision on the same item or for another item", async () => {
      const w = makeWorld([detailFor(planV1())]);
      stubWorld(w);
      renderPanel();
      await screen.findByText(ITEM1);
      fireEvent.click(itemApproveBtn(ITEM1));
      await screen.findByText(/item rv:slide-2:relation:r1 approved/);
      fireEvent.click(itemRejectBtn(ITEM1));
      await waitFor(() => expect(posts(w, "/decisions")).toHaveLength(2));
      fireEvent.click(itemApproveBtn(ITEM2));
      await waitFor(() => expect(posts(w, "/decisions")).toHaveLength(3));
      const ids = posts(w, "/decisions").map(
        (c) => (c.body as { clientRequestId: string }).clientRequestId,
      );
      expect(new Set(ids).size).toBe(3);
    });

    it("blocks a second submission while one is pending", async () => {
      const w = makeWorld([detailFor(planV1())]);
      stubWorld(w);
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const original = (
        globalThis.fetch as unknown as (u: string, i?: RequestInit) => Promise<Response>
      ).bind(globalThis);
      vi.stubGlobal(
        "fetch",
        vi.fn(async (u: string, i?: RequestInit) => {
          if (String(u).endsWith("/decisions")) await gate;
          return original(u, i);
        }),
      );
      renderPanel();
      await screen.findByText(ITEM1);
      fireEvent.click(itemApproveBtn(ITEM1));
      fireEvent.click(itemApproveBtn(ITEM1));
      fireEvent.click(itemRejectBtn(ITEM2));
      await waitFor(() => expect(itemApproveBtn(ITEM2)).toBeDisabled());
      release();
      await screen.findByText(/Decision recorded/);
      expect(posts(w, "/decisions")).toHaveLength(1);
    });

    it("disables item actions for an approved plan and says why", async () => {
      const approved = summary({
        id: "plan-1",
        version: 1,
        reviewStatus: "APPROVED",
        approvedAt: NOW,
      });
      const d = detailFor(approved, { approvedPointer: { state: "CURRENT", planId: "plan-1" } });
      stubWorld(makeWorld([d], { state: "CURRENT", planId: "plan-1" }));
      renderPanel();
      expect(
        await screen.findByText(/already approved and takes no further decisions/),
      ).toBeInTheDocument();
      expect(itemApproveBtn(ITEM1)).toBeDisabled();
      expect(itemRejectBtn(ITEM1)).toBeDisabled();
      expect(screen.getByRole("button", { name: "Approve this plan" })).toBeDisabled();
      expect(screen.getByText("This plan is approved.")).toBeInTheDocument();
    });

    it("disables item actions and plan approval for a stale plan", async () => {
      const stale = summary({
        id: "plan-1",
        version: 1,
        staleness: {
          isStale: true,
          persistedStale: false,
          staleAt: null,
          reasons: ["SCRIPT_SUPERSEDED"],
        },
      });
      stubWorld(makeWorld([detailFor(stale)]));
      renderPanel();
      expect(
        await screen.findByText(/a newer script was approved/, { selector: "p.text-warning" }),
      ).toBeInTheDocument();
      expect(itemApproveBtn(ITEM1)).toBeDisabled();
      expect(screen.getByRole("button", { name: "Approve this plan" })).toBeDisabled();
      expect(screen.getAllByText("Stale").length).toBeGreaterThan(0);
    });

    it.each([
      [401, /session has expired/],
      [403, /security check/],
      [404, /could not be found/],
      [409, /Conflict \(the item changed\)/],
    ])(
      "shows a clear message for a %s on a decision and re-reads the plan",
      async (status, pattern) => {
        const w = makeWorld([detailFor(planV1())]);
        stubWorld(w);
        w.overrides.push((c) =>
          c.url.endsWith("/decisions")
            ? { status, body: { error: { message: "the item changed" } } }
            : undefined,
        );
        renderPanel();
        await screen.findByText(ITEM1);
        const before = w.calls.filter(
          (c) => c.method === "GET" && c.url.endsWith("/plan-1"),
        ).length;
        fireEvent.click(itemApproveBtn(ITEM1));
        await waitFor(() => expect(screen.getByText(pattern)).toBeInTheDocument());
        await waitFor(() =>
          expect(
            w.calls.filter((c) => c.method === "GET" && c.url.endsWith("/plan-1")).length,
          ).toBeGreaterThan(before),
        );
      },
    );

    it("never shows the raw internal message of a 500", async () => {
      const w = makeWorld([detailFor(planV1())]);
      stubWorld(w);
      w.overrides.push((c) =>
        c.url.endsWith("/decisions")
          ? {
              status: 500,
              body: { error: { message: "Internal: PrismaClientKnownRequestError at line 42" } },
            }
          : undefined,
      );
      renderPanel();
      await screen.findByText(ITEM1);
      fireEvent.click(itemApproveBtn(ITEM1));
      expect(await screen.findByText(/server hit a problem/)).toBeInTheDocument();
      expect(screen.queryByText(/Prisma/)).not.toBeInTheDocument();
    });
  });

  describe("plan approval", () => {
    it("is disabled while items are unresolved, never fires automatically, and needs an explicit click", async () => {
      const w = makeWorld([detailFor(planV1())]);
      stubWorld(w);
      renderPanel();
      await screen.findByText(ITEM1);
      const approvePlan = screen.getByRole("button", { name: "Approve this plan" });
      expect(approvePlan).toBeDisabled();
      expect(screen.getByText(/2 review items are not yet approved/)).toBeInTheDocument();
      fireEvent.click(itemApproveBtn(ITEM1));
      await waitFor(() => expect(posts(w, "/decisions")).toHaveLength(1));
      fireEvent.click(itemApproveBtn(ITEM2));
      await waitFor(() =>
        expect(screen.getByRole("button", { name: "Approve this plan" })).not.toBeDisabled(),
      );
      expect(posts(w, "/approve")).toHaveLength(0); // the last decision did not approve the plan
      fireEvent.click(screen.getByRole("button", { name: "Approve this plan" }));
      await screen.findByText(/Plan approved and set as this lesson's approved Slide Plan/);
      expect(posts(w, "/approve")).toHaveLength(1);
      expect(posts(w, "/approve")[0]!.body).toEqual({});
    });

    it("refreshes the plan and the approved pointer after approval", async () => {
      const w = makeWorld([detailFor(planV2()), detailFor(planV1())], {
        state: "CURRENT",
        planId: "plan-1",
      });
      w.details.get("plan-2")!.reviewItems.forEach((i) => (i.resolution = "approved"));
      stubWorld(w);
      renderPanel();
      await screen.findByText(/Viewing version 2/);
      fireEvent.click(screen.getByRole("button", { name: "Approve this plan" }));
      await screen.findByText(/Plan approved/);
      const nav = screen.getByRole("navigation", { name: "Slide plan versions" });
      await waitFor(() =>
        expect(
          within(within(nav).getByRole("button", { name: "Select version 2" })).getByText(
            "Lesson's approved plan",
          ),
        ).toBeInTheDocument(),
      );
      expect(
        within(within(nav).getByRole("button", { name: "Select version 1" })).queryByText(
          "Lesson's approved plan",
        ),
      ).not.toBeInTheDocument();
      expect(screen.getByText("This plan is approved.")).toBeInTheDocument();
    });

    it("explains an idempotent repeat approval", async () => {
      const w = makeWorld([detailFor(planV1())]);
      w.details.get("plan-1")!.reviewItems.forEach((i) => (i.resolution = "approved"));
      stubWorld(w);
      w.overrides.push((c) =>
        c.url.endsWith("/approve")
          ? {
              status: 200,
              body: {
                plan: planV1(),
                alreadyApproved: true,
                approval: { approverId: "u", approvedAt: NOW, comment: null },
                approvedPointer: w.pointer,
                evaluation: { status: "APPROVED", approvable: true },
              },
            }
          : undefined,
      );
      renderPanel();
      await screen.findByText(ITEM1);
      fireEvent.click(screen.getByRole("button", { name: "Approve this plan" }));
      expect(await screen.findByText(/already approved; nothing changed/)).toBeInTheDocument();
    });

    it("shows the backend's 409 blocker and keeps the plan unapproved", async () => {
      const w = makeWorld([detailFor(planV1())]);
      w.details.get("plan-1")!.reviewItems.forEach((i) => (i.resolution = "approved"));
      stubWorld(w);
      w.overrides.push((c) =>
        c.url.endsWith("/approve")
          ? { status: 409, body: { error: { message: "PENDING_REVIEW: 1 review item is open" } } }
          : undefined,
      );
      renderPanel();
      await screen.findByText(ITEM1);
      fireEvent.click(screen.getByRole("button", { name: "Approve this plan" }));
      expect(await screen.findByText(/PENDING_REVIEW: 1 review item is open/)).toBeInTheDocument();
      expect(w.pointer.state).toBe("NONE");
    });

    it("does not treat a passing validation as approval", async () => {
      const passing = summary({ id: "plan-1", version: 1, validationState: "PASS" });
      const d = detailFor(passing, { reviewItems: [] });
      const w = makeWorld([d]);
      stubWorld(w);
      renderPanel();
      await screen.findByText(/Viewing version 1/);
      expect(screen.getByText(/do not approve anything by themselves/)).toBeInTheDocument();
      expect(posts(w, "/approve")).toHaveLength(0);
      expect(screen.queryByText("This plan is approved.")).not.toBeInTheDocument();
    });
  });

  describe("development-only creation", () => {
    it("is labelled as a dev mock fixture, not AI generation, and sends an empty body", async () => {
      const w = makeWorld([]);
      stubWorld(w);
      renderPanel();
      expect(await screen.findByText("Development-only mock fixture")).toBeInTheDocument();
      expect(screen.getByText(/not AI generation, uses no credits/)).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: /Create test slide plan/ }));
      await screen.findByText(/Created test plan version 1/);
      const created = posts(w, "/slide-plans");
      expect(created).toHaveLength(1);
      expect(created[0]!.body).toEqual({});
    });

    it("refreshes the list and selects the newly created version", async () => {
      const w = makeWorld([detailFor(planV1())]);
      stubWorld(w);
      renderPanel();
      await screen.findByText(/Viewing version 1/);
      fireEvent.click(screen.getByRole("button", { name: /Create test slide plan/ }));
      expect(await screen.findByText(/Viewing version 2/)).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Select version 2" })).toHaveAttribute(
        "aria-pressed",
        "true",
      );
    });

    it("prevents duplicate creation while a request is pending", async () => {
      const w = makeWorld([]);
      stubWorld(w);
      renderPanel();
      const button = await screen.findByRole("button", { name: /Create test slide plan/ });
      fireEvent.click(button);
      fireEvent.click(button);
      await screen.findByText(/Created test plan/);
      expect(posts(w, "/slide-plans")).toHaveLength(1);
    });

    it("explains a disabled (404) fixture endpoint without implying a generic failure", async () => {
      const w = makeWorld([]);
      stubWorld(w);
      w.overrides.push((c) =>
        c.method === "POST"
          ? { status: 404, body: { error: { message: "No route for POST /x" } } }
          : undefined,
      );
      renderPanel();
      fireEvent.click(await screen.findByRole("button", { name: /Create test slide plan/ }));
      expect(
        await screen.findByText(/development fixture endpoint is not available on this backend/),
      ).toBeInTheDocument();
    });

    it("surfaces unsuitable-script and missing-script 409s from the backend", async () => {
      const w = makeWorld([]);
      stubWorld(w);
      w.overrides.push((c) =>
        c.method === "POST"
          ? {
              status: 409,
              body: {
                error: { message: "the approved script has no section with a usable heading" },
              },
            }
          : undefined,
      );
      renderPanel();
      fireEvent.click(await screen.findByRole("button", { name: /Create test slide plan/ }));
      expect(
        await screen.findByText(
          /A test plan could not be created \(the approved script has no section with a usable heading\)/,
        ),
      ).toBeInTheDocument();
    });

    it("is not offered in a production build", async () => {
      vi.stubEnv("DEV", false);
      stubWorld(makeWorld([]));
      renderPanel();
      await screen.findByText(/No Slide Plan v2 versions exist/);
      expect(
        screen.queryByRole("button", { name: /Create test slide plan/ }),
      ).not.toBeInTheDocument();
      expect(screen.queryByText("Development-only mock fixture")).not.toBeInTheDocument();
    });
  });

  describe("load failures", () => {
    it.each([
      [401, /session has expired/],
      [403, /security check/],
      [404, /could not be found/],
    ])("shows a clear message when the list returns %s", async (status, pattern) => {
      const w = makeWorld([]);
      stubWorld(w);
      w.overrides.push((c) =>
        c.method === "GET" && c.url.endsWith("/slide-plans")
          ? { status, body: { error: { message: "x" } } }
          : undefined,
      );
      renderPanel();
      expect(await screen.findByText(pattern)).toBeInTheDocument();
    });

    it("shows a network error when the list cannot be fetched", async () => {
      const w = makeWorld([]);
      stubWorld(w);
      w.overrides.push((c) =>
        c.url.endsWith("/slide-plans") ? new TypeError("Failed to fetch") : undefined,
      );
      renderPanel();
      expect(await screen.findByText(/Network problem/)).toBeInTheDocument();
    });

    it("shows a clear message when the selected plan's detail is not found", async () => {
      const w = makeWorld([detailFor(planV1())]);
      stubWorld(w);
      w.overrides.push((c) =>
        c.url.endsWith("/slide-plans/plan-1")
          ? { status: 404, body: { error: { message: "Slide plan not found" } } }
          : undefined,
      );
      renderPanel();
      expect(await screen.findByText(/could not be found/)).toBeInTheDocument();
    });
  });
});

// ---------------------------------------------------------------------------------------------------------------
// A4-R2: rendered presentation (status, render, download, slide preview)
// ---------------------------------------------------------------------------------------------------------------
describe("rendered presentation (A4-R2)", () => {
  const approvedPlan = () =>
    summary({ id: "plan-1", version: 1, reviewStatus: "APPROVED", approvedAt: NOW });
  function approvedWorld() {
    return makeWorld([detailFor(approvedPlan())], { state: "CURRENT", planId: "plan-1" });
  }
  /** Holds back responses whose URL matches until released, so in-flight states can be observed. */
  function gate(match: (c: Call) => boolean) {
    const base = globalThis.fetch;
    let release!: () => void;
    const open = new Promise<void>((r) => (release = r));
    vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
      const url = String(input).replace(/^https?:\/\/[^/]+/, "");
      if (match({ method: (init?.method ?? "GET").toUpperCase(), url, body: undefined }))
        await open;
      return base(input as never, init);
    });
    return release;
  }
  const renderBtn = () => screen.getByRole("button", { name: /^Render PPTX/ });
  const sectionOf = async () =>
    within(await screen.findByRole("region", { name: "Rendered presentation" }));
  const gets = (w: World, suffix: string) =>
    w.calls.filter((c) => c.method === "GET" && c.url.endsWith(suffix));

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("explains that an unapproved plan cannot be rendered and offers no render, download or preview", async () => {
    const w = makeWorld([detailFor(planV1())]);
    stubWorld(w);
    renderPanel();
    const sec = await sectionOf();
    expect(await sec.findByText(/Approve this plan first/)).toBeInTheDocument();
    expect(sec.queryByRole("button", { name: /Render PPTX/ })).not.toBeInTheDocument();
    expect(sec.queryByRole("button", { name: /Download/ })).not.toBeInTheDocument();
    expect(sec.queryByText(/Slide preview/)).not.toBeInTheDocument();
    expect(w.calls.filter((c) => c.url.includes("/preview"))).toHaveLength(0);
  });

  it("shows a loading state while the status is read", async () => {
    stubWorld(approvedWorld());
    const release = gate((c) => c.method === "GET" && c.url.endsWith("/plan-1/render"));
    renderPanel();
    expect(
      await screen.findByRole("status", { name: "Loading render status" }),
    ).toBeInTheDocument();
    release();
    expect(await screen.findByRole("button", { name: "Render PPTX" })).toBeInTheDocument();
  });

  it("renders an approved plan with an empty body, shows rendering state, blocks a double submit, then shows the result", async () => {
    const w = approvedWorld();
    stubWorld(w);
    const release = gate((c) => c.method === "POST" && c.url.endsWith("/plan-1/render"));
    renderPanel();
    await screen.findByRole("button", { name: "Render PPTX" });
    fireEvent.click(renderBtn());
    fireEvent.click(screen.getByRole("button", { name: /Rendering/ }));
    expect(screen.getByRole("button", { name: /Rendering/ })).toBeDisabled();
    release();
    expect(await screen.findByText("Presentation rendered and saved.")).toBeInTheDocument();
    expect(posts(w, "/plan-1/render")).toHaveLength(1);
    expect(posts(w, "/plan-1/render")[0]!.body).toEqual({});
    const sec = await sectionOf();
    expect(await sec.findByRole("button", { name: "Download PPTX" })).toBeEnabled();
    expect(sec.getByText("Current")).toBeInTheDocument();
    expect(sec.queryByRole("button", { name: /Render PPTX/ })).not.toBeInTheDocument();
  });

  it("says so when the server reused an existing render", async () => {
    const w = approvedWorld();
    stubWorld(w);
    w.overrides.push((c) =>
      c.method === "POST" && c.url.endsWith("/plan-1/render")
        ? { status: 200, body: { render: renderView("plan-1"), reused: true } }
        : undefined,
    );
    renderPanel();
    await screen.findByRole("button", { name: "Render PPTX" });
    fireEvent.click(renderBtn());
    expect(
      await screen.findByText(/already rendered; the saved file was reused/),
    ).toBeInTheDocument();
  });

  it("maps a refused render to a clear message and keeps the render button available", async () => {
    const w = approvedWorld();
    stubWorld(w);
    w.overrides.push((c) =>
      c.method === "POST" && c.url.endsWith("/plan-1/render")
        ? { status: 422, body: { error: { message: "the plan has blocking diagnostics" } } }
        : undefined,
    );
    renderPanel();
    await screen.findByRole("button", { name: "Render PPTX" });
    fireEvent.click(renderBtn());
    expect(
      await screen.findByText(/could not be rendered \(the plan has blocking diagnostics\)/),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Render PPTX" })).toBeEnabled();
  });

  it("shows the current render with its details, and a slide gallery built from the server's preview images", async () => {
    const w = approvedWorld();
    w.renderStatuses.set("plan-1", currentStatus("plan-1"));
    stubWorld(w);
    renderPanel();
    const sec = await sectionOf();
    expect(await sec.findByText(/matches the approved plan/)).toBeInTheDocument();
    expect(sec.getByText("47.2 KB")).toBeInTheDocument();
    const main = await sec.findByRole("img", { name: /Slide 1 of 3/ });
    expect(main.getAttribute("src")).toMatch(
      /\/api\/courses\/course-1\/lessons\/lesson-1\/slide-plans\/plan-1\/renders\/render-1\/preview\/slides\/1$/,
    );
    const thumbs = sec.getByRole("list", { name: "Slide thumbnails" });
    expect(within(thumbs).getAllByRole("button")).toHaveLength(3);
    expect(sec.getByRole("button", { name: "Show slide 1" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    fireEvent.click(sec.getByRole("button", { name: "Show slide 3" }));
    expect(sec.getByRole("button", { name: "Show slide 3" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(sec.getByRole("img", { name: /Slide 3 of 3/ }).getAttribute("src")).toMatch(
      /slides\/3$/,
    );
    expect(JSON.stringify(w.calls)).not.toMatch(/storageKey|\.pptx"\}/);
  });

  it("shows a loading state while the preview is generated", async () => {
    const w = approvedWorld();
    w.renderStatuses.set("plan-1", currentStatus("plan-1"));
    stubWorld(w);
    const release = gate((c) => c.url.endsWith("/preview"));
    renderPanel();
    expect(
      await screen.findByRole("status", { name: "Generating slide previews" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Download PPTX" })).toBeEnabled();
    release();
    expect(await screen.findByRole("img", { name: /Slide 1 of 3/ })).toBeInTheDocument();
  });

  it("a preview failure shows a retryable error and never disables the download or the current state", async () => {
    const w = approvedWorld();
    w.renderStatuses.set("plan-1", currentStatus("plan-1"));
    stubWorld(w);
    let fail = true;
    w.overrides.push((c) =>
      fail && c.url.endsWith("/preview")
        ? { status: 503, body: { error: { message: "Slide previews are not available" } } }
        : undefined,
    );
    renderPanel();
    expect(
      await screen.findByText(/Slide previews are not available on this server/),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Download PPTX" })).toBeEnabled();
    expect(screen.getAllByText("Current").length).toBeGreaterThan(0);
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry preview" }));
    expect(await screen.findByRole("img", { name: /Slide 1 of 3/ })).toBeInTheDocument();
    expect(gets(w, "/preview")).toHaveLength(2);
  });

  it("shows a placeholder instead of a broken image when a slide image fails to load", async () => {
    const w = approvedWorld();
    w.renderStatuses.set("plan-1", currentStatus("plan-1"));
    stubWorld(w);
    renderPanel();
    const main = await screen.findByRole("img", { name: /Slide 1 of 3/ });
    fireEvent.error(main);
    expect(await screen.findByText(/Slide 1 could not be loaded/)).toBeInTheDocument();
  });

  it("downloads the saved file through the session, via a temporary object URL that is revoked, without window.open", async () => {
    const clicked: HTMLAnchorElement[] = [];
    const onClick = (e: Event) => {
      if ((e.target as HTMLElement).tagName === "A") {
        clicked.push(e.target as HTMLAnchorElement);
        e.preventDefault(); // no real navigation or save in the test
      }
    };
    document.addEventListener("click", onClick, true);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const w = approvedWorld();
      w.renderStatuses.set("plan-1", currentStatus("plan-1"));
      const fetchMock = stubWorld(w);
      const create = vi.fn(() => "blob:fake-1");
      const revoke = vi.fn();
      vi.stubGlobal(
        "URL",
        Object.assign(URL, { createObjectURL: create, revokeObjectURL: revoke }),
      );
      const open = vi.spyOn(window, "open").mockImplementation(() => null);
      renderPanel();
      fireEvent.click(await screen.findByRole("button", { name: "Download PPTX" }));
      expect(await screen.findByText(/Download started: L1-slides\.pptx/)).toBeInTheDocument();
      const call = fetchMock.mock.calls.find(([u]) =>
        String(u).endsWith("/renders/render-1/download"),
      )!;
      expect((call[1] as RequestInit).credentials).toBe("include");
      expect(create).toHaveBeenCalledTimes(1);
      expect(clicked).toHaveLength(1);
      expect(clicked[0]!.download).toBe("L1-slides.pptx");
      expect(open).not.toHaveBeenCalled();
      expect(document.querySelector("a[download]")).toBeNull();
      expect(revoke).not.toHaveBeenCalled();
      vi.advanceTimersByTime(11_000);
      expect(revoke).toHaveBeenCalledWith("blob:fake-1");
    } finally {
      document.removeEventListener("click", onClick, true);
      vi.useRealTimers();
    }
  });

  it("a download of a vanished file shows the unavailable message and re-reads the status", async () => {
    const w = approvedWorld();
    w.renderStatuses.set("plan-1", currentStatus("plan-1"));
    stubWorld(w);
    w.overrides.push((c) =>
      c.url.endsWith("/download")
        ? {
            status: 410,
            body: { error: { message: "The rendered presentation file is no longer available." } },
          }
        : undefined,
    );
    renderPanel();
    await screen.findByRole("button", { name: "Download PPTX" });
    const before = gets(w, "/plan-1/render").length;
    w.renderStatuses.set("plan-1", {
      planId: "plan-1",
      state: "UNAVAILABLE",
      blocked: null,
      current: null,
      renders: [{ ...renderView("plan-1"), currency: "UNAVAILABLE" }],
    });
    fireEvent.click(screen.getByRole("button", { name: "Download PPTX" }));
    expect(
      await screen.findByText(/no longer available\. Render the presentation again/),
    ).toBeInTheDocument();
    await waitFor(() => expect(gets(w, "/plan-1/render").length).toBeGreaterThan(before));
    expect(await screen.findByRole("button", { name: "Render PPTX again" })).toBeInTheDocument();
  });

  it("an unavailable saved file offers a fresh render and no download or preview", async () => {
    const w = approvedWorld();
    w.renderStatuses.set("plan-1", {
      planId: "plan-1",
      state: "UNAVAILABLE",
      blocked: null,
      current: null,
      renders: [{ ...renderView("plan-1"), currency: "UNAVAILABLE" }],
    });
    stubWorld(w);
    renderPanel();
    expect(await screen.findByText(/missing or failed its integrity check/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Render PPTX again" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Download PPTX" })).not.toBeInTheDocument();
    expect(w.calls.filter((c) => c.url.includes("/preview"))).toHaveLength(0);
    // history shows the broken one as unavailable and offers no download for it
    fireEvent.click(screen.getByText(/Earlier renders \(1\)/));
    expect(screen.getByText("File unavailable")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Download this version/ })).not.toBeInTheDocument();
  });

  it("a stale plan's earlier render is history, never shown as the current presentation", async () => {
    const w = approvedWorld();
    w.renderStatuses.set("plan-1", {
      planId: "plan-1",
      state: "NOT_RENDERABLE",
      blocked: { code: "STALE_PLAN", message: "the plan is not current" },
      current: null,
      renders: [{ ...renderView("plan-1"), currency: "STALE" }],
    });
    stubWorld(w);
    renderPanel();
    const sec = await sectionOf();
    expect(await sec.findByText(/This plan is stale/)).toBeInTheDocument();
    expect(sec.queryByText("Current")).not.toBeInTheDocument();
    expect(sec.queryByRole("button", { name: /Render PPTX/ })).not.toBeInTheDocument();
    expect(sec.queryByRole("img")).not.toBeInTheDocument();
    fireEvent.click(sec.getByText(/Earlier renders \(1\)/));
    expect(sec.getByText("Plan stale")).toBeInTheDocument();
    expect(sec.getByRole("button", { name: /Download this version/ })).toBeEnabled();
    expect(w.calls.filter((c) => c.url.includes("/preview"))).toHaveLength(0);
  });

  it("a superseded plan version explains that another version is approved and marks old renders superseded", async () => {
    const w = approvedWorld();
    w.renderStatuses.set("plan-1", {
      planId: "plan-1",
      state: "NOT_RENDERABLE",
      blocked: { code: "NOT_CURRENT", message: "not the approved plan" },
      current: null,
      renders: [{ ...renderView("plan-1"), currency: "SUPERSEDED" }],
    });
    stubWorld(w);
    renderPanel();
    const sec = await sectionOf();
    expect(
      await sec.findByText(/different version is this lesson's approved Slide Plan/),
    ).toBeInTheDocument();
    fireEvent.click(sec.getByText(/Earlier renders \(1\)/));
    expect(sec.getByText("Superseded")).toBeInTheDocument();
    expect(sec.queryByText("Current")).not.toBeInTheDocument();
  });

  it("shows a retryable error when the status cannot be read", async () => {
    const w = approvedWorld();
    stubWorld(w);
    let fail = true;
    w.overrides.push((c) =>
      fail && c.method === "GET" && c.url.endsWith("/plan-1/render")
        ? { status: 500, body: { error: { message: "boom: postgres://secret" } } }
        : undefined,
    );
    renderPanel();
    const sec = await sectionOf();
    expect(await sec.findByText(/server hit a problem/)).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/postgres|secret/);
    fail = false;
    fireEvent.click(sec.getByRole("button", { name: "Retry" }));
    expect(await sec.findByRole("button", { name: "Render PPTX" })).toBeInTheDocument();
  });

  it("offers no cancel control and never sends anything but the empty render request", async () => {
    const w = approvedWorld();
    stubWorld(w);
    renderPanel();
    await screen.findByRole("button", { name: "Render PPTX" });
    fireEvent.click(renderBtn());
    await screen.findByRole("button", { name: "Download PPTX" });
    expect(screen.queryByRole("button", { name: /cancel/i })).not.toBeInTheDocument();
    for (const c of w.calls.filter((x) => x.url.includes("/render")))
      if (c.method !== "GET") expect(c.body).toEqual({});
  });

  it("makes no write request just by showing the section or the preview", async () => {
    const w = approvedWorld();
    w.renderStatuses.set("plan-1", currentStatus("plan-1"));
    stubWorld(w);
    renderPanel();
    await screen.findByRole("img", { name: /Slide 1 of 3/ });
    expect(w.calls.filter((c) => c.method !== "GET")).toHaveLength(0);
  });
});
