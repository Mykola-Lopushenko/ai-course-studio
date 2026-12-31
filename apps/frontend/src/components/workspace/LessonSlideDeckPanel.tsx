import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Textarea } from "@/components/ui/textarea";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import {
  IconLayout,
  IconCheckCircle,
  IconEdit,
  IconAlertTriangle,
  IconRefresh,
  IconDownload,
} from "@/components/icons";
import { useStartGeneration } from "@/hooks/useGeneration";
import { GenerationJobStatus } from "@/components/workspace/GenerationJobStatus";
import { useScriptVersions } from "@/hooks/useScripts";
import {
  useCurrentSlideDeck,
  useSlideVersions,
  currentSlideKey,
  useEditSlideDeck,
  useApproveSlideDeckVersion,
  useRestoreSlideDeckVersion,
  useRenderCurrentSlideDeckVersion,
  getSlideDeckDownloadUrl,
} from "@/hooks/useSlides";
import type { Slide, SlideDeckVersion } from "@ai-course-builder/shared";

function formatBytes(bytes: number | null): string {
  if (bytes == null) return "unknown size";
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  return `${(kb / 1024).toFixed(1)} MB`;
}

function SlideCard({ slide }: { slide: Slide }) {
  return (
    <div className="flex flex-col gap-2 rounded-md border border-border p-4">
      <div className="flex flex-wrap items-center gap-2">
        <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full border border-border text-[10px] text-muted-foreground">
          {slide.order}
        </span>
        <p className="text-sm font-semibold">{slide.title}</p>
        {slide.layout && <Badge variant="muted">{slide.layout.replace(/_/g, " ")}</Badge>}
      </div>
      {slide.subtitle && <p className="text-sm text-muted-foreground">{slide.subtitle}</p>}
      {slide.bullets && slide.bullets.length > 0 && (
        <ul className="list-disc space-y-1 pl-5 text-sm text-foreground">
          {slide.bullets.map((bullet, idx) => (
            <li key={idx}>{bullet}</li>
          ))}
        </ul>
      )}
      {slide.visual && (
        <div className="rounded-md border border-dashed border-border px-3 py-2 text-xs text-muted-foreground">
          Suggested {slide.visual.kind}: {slide.visual.description}
        </div>
      )}
      {slide.notes && <p className="text-xs italic text-muted-foreground">Notes: {slide.notes}</p>}
    </div>
  );
}

interface EditableSlideState {
  title: string;
  subtitle: string;
  bulletsText: string;
  notes: string;
}

function SlideDeckEditForm({
  deck,
  onCancel,
  onSave,
  isSaving,
}: {
  deck: SlideDeckVersion;
  onCancel: () => void;
  onSave: (slides: Slide[]) => void;
  isSaving: boolean;
}) {
  const [editState, setEditState] = useState<EditableSlideState[]>(
    deck.slides.map((s) => ({
      title: s.title,
      subtitle: s.subtitle ?? "",
      bulletsText: (s.bullets ?? []).join("\n"),
      notes: s.notes ?? "",
    })),
  );

  function updateSlide(idx: number, patch: Partial<EditableSlideState>) {
    setEditState((prev) => prev.map((s, i) => (i === idx ? { ...s, ...patch } : s)));
  }

  function handleSave() {
    const slides: Slide[] = deck.slides.map((original, idx) => {
      const edited = editState[idx];
      const bullets = edited.bulletsText
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);
      return {
        ...original,
        title: edited.title.trim() || original.title,
        subtitle: edited.subtitle.trim() || undefined,
        bullets: bullets.length > 0 ? bullets : undefined,
        notes: edited.notes.trim() || undefined,
      };
    });
    onSave(slides);
  }

  return (
    <div className="flex flex-col gap-4">
      {deck.slides.map((slide, idx) => (
        <div key={slide.id} className="flex flex-col gap-2 rounded-md border border-border p-4">
          <div className="flex items-center gap-2">
            <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full border border-border text-[10px] text-muted-foreground">
              {slide.order}
            </span>
            <label className="text-xs font-medium uppercase tracking-wide text-muted-foreground">Title</label>
          </div>
          <Input value={editState[idx].title} onChange={(e) => updateSlide(idx, { title: e.target.value })} />
          <label className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            Subtitle (optional)
          </label>
          <Input value={editState[idx].subtitle} onChange={(e) => updateSlide(idx, { subtitle: e.target.value })} />
          <label className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            Bullets (one per line)
          </label>
          <Textarea
            value={editState[idx].bulletsText}
            onChange={(e) => updateSlide(idx, { bulletsText: e.target.value })}
            rows={4}
          />
          <label className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            Speaker notes (optional)
          </label>
          <Textarea value={editState[idx].notes} onChange={(e) => updateSlide(idx, { notes: e.target.value })} rows={2} />
        </div>
      ))}
      <div className="flex gap-2">
        <Button size="sm" disabled={isSaving} onClick={handleSave}>
          {isSaving ? "Saving..." : "Save as new version"}
        </Button>
        <Button size="sm" variant="outline" disabled={isSaving} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

function SlideDeckDetails({ courseId, lessonId, deck }: { courseId: string; lessonId: string; deck: SlideDeckVersion }) {
  const editDeck = useEditSlideDeck(courseId, lessonId);
  const approveVersion = useApproveSlideDeckVersion(courseId, lessonId);
  const restoreVersion = useRestoreSlideDeckVersion(courseId, lessonId);
  const renderCurrent = useRenderCurrentSlideDeckVersion(courseId, lessonId);
  const { data: historyData } = useSlideVersions(courseId, lessonId);
  const [editing, setEditing] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const isStale = deck.status === "stale";
  const isApprovedOrWaived = deck.status === "approved" || deck.status === "waived";
  const versions = historyData?.versions ?? [];
  const olderVersions = versions.filter((v) => v.id !== deck.id);
  const sortedSlides = [...deck.slides].sort((a, b) => a.order - b.order);

  async function handleApprove() {
    setActionError(null);
    try {
      await approveVersion.mutateAsync(deck.id);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Could not approve this slide deck.");
    }
  }

  async function handleRestore(versionId: string) {
    setActionError(null);
    try {
      await restoreVersion.mutateAsync(versionId);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Could not restore that version.");
    }
  }

  async function handleRender() {
    setActionError(null);
    try {
      await renderCurrent.mutateAsync();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Could not render the PowerPoint file.");
    }
  }

  if (editing) {
    return (
      <>
      <SlideDeckEditForm
        deck={deck}
        isSaving={editDeck.isPending}
        onCancel={() => setEditing(false)}
        onSave={async (slides) => {
          setActionError(null);
          try {
            await editDeck.mutateAsync({ slides });
            setEditing(false);
          } catch (err) {
            setActionError(err instanceof Error ? err.message : "Could not save this slide deck edit.");
          }
        }}
      />
      {/* B5.6 (F44): a refused save (e.g. 409 SLIDE_DECK_BASIS_SUPERSEDED) keeps the editor and the unsaved slides open and says why. */}
      {actionError && (
        <p role="alert" className="text-sm text-danger">
          {actionError}
        </p>
      )}
      </>
    );
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <p className="text-sm font-medium">Version {deck.version}</p>
        <Badge variant={isApprovedOrWaived ? "success" : isStale ? "warning" : "muted"}>{deck.status}</Badge>
        <span className="text-xs text-muted-foreground">{deck.slides.length} slides</span>
      </div>

      {isStale && (
        <div className="flex items-start gap-2 rounded-md border border-warning/30 bg-warning/10 px-3 py-2 text-sm text-warning">
          <IconAlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <p>
            The script this deck was built from changed after it was approved, so it is no longer current.
            Regenerate the deck for a fresh version, or restore an earlier version from the history below.
          </p>
        </div>
      )}

      {actionError && <p className="text-sm text-danger">{actionError}</p>}

      <div className="flex flex-col gap-3">
        {sortedSlides.map((slide) => (
          <SlideCard key={slide.id} slide={slide} />
        ))}
      </div>

      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" onClick={() => setEditing(true)}>
          <IconEdit className="h-3.5 w-3.5" /> Edit slides
        </Button>
        {!isApprovedOrWaived && !isStale && (
          <Button size="sm" disabled={approveVersion.isPending} onClick={handleApprove}>
            <IconCheckCircle className="h-3.5 w-3.5" /> {approveVersion.isPending ? "Approving..." : "Approve slides"}
          </Button>
        )}
        {olderVersions.length > 0 && (
          <Button size="sm" variant="ghost" onClick={() => setShowHistory((v) => !v)}>
            <IconRefresh className="h-3.5 w-3.5" /> {showHistory ? "Hide" : "Show"} previous versions (
            {olderVersions.length})
          </Button>
        )}
      </div>

      {showHistory && olderVersions.length > 0 && (
        <ul className="flex flex-col gap-2 border-t border-border pt-3">
          {olderVersions.map((v) => (
            <li key={v.id} className="flex items-center justify-between gap-2 rounded-md border border-border p-2.5">
              <span className="flex items-center gap-2 text-sm">
                Version {v.version}
                <Badge variant={v.status === "approved" || v.status === "waived" ? "success" : "muted"}>
                  {v.status}
                </Badge>
              </span>
              <Button size="sm" variant="outline" disabled={restoreVersion.isPending} onClick={() => handleRestore(v.id)}>
                Restore
              </Button>
            </li>
          ))}
        </ul>
      )}

      <div className="flex flex-col gap-2 border-t border-border pt-4">
        <p className="text-sm font-medium">PowerPoint export</p>
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" variant="outline" disabled={renderCurrent.isPending} onClick={handleRender}>
            {renderCurrent.isPending ? "Rendering..." : deck.pptxFile ? "Re-render PowerPoint" : "Render PowerPoint"}
          </Button>
          {deck.pptxFile ? (
            <>
              <Button
                size="sm"
                onClick={() => window.open(getSlideDeckDownloadUrl(courseId, lessonId, "current"), "_blank")}
              >
                <IconDownload className="h-3.5 w-3.5" /> Download .pptx
              </Button>
              <span className="text-xs text-muted-foreground">
                {formatBytes(deck.pptxFile.size)} - rendered {new Date(deck.pptxFile.renderedAt).toLocaleString()}
              </span>
            </>
          ) : (
            <span className="text-xs text-muted-foreground">Not rendered yet.</span>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * Self-sufficient panel: decides whether slide generation is offered from
 * the lesson's actual APPROVED-script DEPENDENCY, not from whatever the
 * latest/current script happens to be - so this panel alone enforces the
 * script-before-slides gate, matching how OutlineVersionPanel/StrategyPanel
 * each own their own readiness check.
 *
 * Correctness fix: this used to read useCurrentScript() (the highest-
 * version ScriptVersion) and gate on ITS status. But editing or
 * regenerating an already-approved script forks a new, separate IN_REVIEW
 * version as "current" while leaving the previously-approved version (and
 * Lesson.approvedScriptVersionId) completely untouched - see
 * scripts.service.ts's editScriptVersion/handleScriptSuccess, which never
 * touch the approved pointer. So "current script's status" and "the
 * lesson's actual approved-script dependency" are only the same thing
 * until the very first edit/regeneration after approval - after that,
 * gating on "current" incorrectly relocks Slides even though the backend's
 * own gate (isSlideGenerationReady, slides.service.ts) is still satisfied
 * by the untouched approved version.
 *
 * The fix: mirror the backend's own rule exactly, using data this panel
 * already had available - useScriptVersions() already returns both
 * `approvedVersionId` (Lesson.approvedScriptVersionId) and the full
 * `versions` list (every ScriptVersion, including the approved one, with
 * its own live status) from the existing GET .../scripts endpoint - no new
 * endpoint needed. Slides are ready iff there IS an approved version AND
 * that version's own status is still APPROVED or WAIVED (not STALE) -
 * exactly isSlideGenerationReady's "approvedScriptVersionId set AND that
 * version's status is still live" check, never "whatever the latest
 * version's status is."
 */
export function LessonSlideDeckPanel({ courseId, lessonId }: { courseId: string; lessonId: string }) {
  const queryClient = useQueryClient();
  const scriptVersionsQuery = useScriptVersions(courseId, lessonId);
  const { data, isLoading, isError, isFetching } = useCurrentSlideDeck(courseId, lessonId);
  const [instructions, setInstructions] = useState("");
  const generation = useStartGeneration(courseId, "slides", {
    onSucceeded: () => queryClient.invalidateQueries({ queryKey: currentSlideKey(courseId, lessonId) }),
  });

  if (scriptVersionsQuery.isLoading || isLoading) {
    return <Skeleton className="h-32 w-full" />;
  }
  if (scriptVersionsQuery.isError || isError) {
    return <p className="text-sm text-danger">Could not load this lesson's slides.</p>;
  }

  const approvedVersionId = scriptVersionsQuery.data?.approvedVersionId ?? null;
  const approvedScriptVersion = approvedVersionId
    ? scriptVersionsQuery.data?.versions.find((version) => version.id === approvedVersionId) ?? null
    : null;
  const scriptReady =
    approvedScriptVersion != null &&
    (approvedScriptVersion.status === "approved" || approvedScriptVersion.status === "waived");

  if (!scriptReady) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>Slides</CardTitle>
          <CardDescription>Slide deck generation and PowerPoint export for this lesson.</CardDescription>
        </CardHeader>
        <CardContent>
          <div className="flex items-start gap-2 rounded-md border border-border bg-muted/40 px-3 py-2.5 text-sm text-muted-foreground">
            <IconAlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            <p>Approve the script above before generating slides for this lesson.</p>
          </div>
        </CardContent>
      </Card>
    );
  }

  const deck = data?.deck ?? null;
  const isFinalizing = generation.job?.status === "succeeded" && (!deck || isFetching);

  function handleGenerate() {
    const stageInput: Record<string, unknown> = { lessonId };
    if (instructions.trim()) stageInput.instructions = instructions.trim();
    void generation.start(stageInput);
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Slides</CardTitle>
        <CardDescription>Slide deck generation, editing, and PowerPoint export for this lesson.</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <div className="flex flex-col gap-2">
          <label className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            Instructions (optional)
          </label>
          <Textarea
            value={instructions}
            onChange={(e) => setInstructions(e.target.value)}
            placeholder="e.g. Keep bullets to one line each"
            rows={2}
          />
          <Button
            variant="outline"
            className="w-fit"
            onClick={handleGenerate}
            disabled={generation.isStarting || generation.isPolling}
          >
            <IconLayout className="h-4 w-4" /> {deck ? "Regenerate slides" : "Generate slides"}
          </Button>
        </div>
        <GenerationJobStatus generation={generation} />

        {isFinalizing && <p className="text-sm text-muted-foreground">Finalizing your slide deck...</p>}

        {!deck && !generation.isPolling && !isFinalizing && (
          <p className="text-sm text-muted-foreground">No slide deck generated yet for this lesson.</p>
        )}

        {deck && <SlideDeckDetails courseId={courseId} lessonId={lessonId} deck={deck} />}
      </CardContent>
    </Card>
  );
}
