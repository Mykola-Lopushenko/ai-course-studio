import { useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { IconMic, IconCheckCircle, IconAlertTriangle, IconRefresh, IconDownload, IconSearch } from "@/components/icons";
import { useStartGeneration } from "@/hooks/useGeneration";
import { GenerationJobStatus } from "@/components/workspace/GenerationJobStatus";
import { useScriptVersions } from "@/hooks/useScripts";
import {
  useCurrentAudioVersion,
  useAudioVersions,
  currentAudioKey,
  useApproveAudioVersion,
  useVoiceCapability,
  getAudioDownloadUrl,
  getVoicePreviewUrl,
} from "@/hooks/useVoice";
import type { AudioVersion, VoiceCatalogEntry, VoiceControl } from "@ai-course-builder/shared";

function formatBytes(bytes: number | null): string {
  if (bytes == null) return "unknown size";
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  return `${(kb / 1024).toFixed(1)} MB`;
}

function formatDuration(seconds: number | null): string {
  if (seconds == null) return "unknown length";
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return m > 0 ? `${m}m ${s}s` : `${s}s`;
}

/**
 * Task 14 / Decision 2 "capability model": renders exactly the controls the
 * currently-configured TTS provider reports (empty for the mock provider),
 * never a hardcoded ElevenLabs-specific slider set. Deliberately minimal
 * (a plain number/checkbox input per control) - this is intentionally the
 * smallest useful UI, not a pronunciation/voice-design studio.
 */
function VoiceControlsForm({
  controls,
  values,
  onChange,
}: {
  controls: VoiceControl[];
  values: Record<string, number | boolean>;
  onChange: (key: string, value: number | boolean) => void;
}) {
  if (controls.length === 0) return null;
  return (
    <div className="flex flex-col gap-2 rounded-md border border-border p-3">
      <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">Voice settings</p>
      <div className="flex flex-wrap gap-4">
        {controls.map((control) => (
          <label key={control.key} className="flex flex-col gap-1 text-xs text-muted-foreground">
            {control.label}
            {control.kind === "boolean" ? (
              <input
                type="checkbox"
                checked={Boolean(values[control.key] ?? control.default ?? false)}
                onChange={(e) => onChange(control.key, e.target.checked)}
              />
            ) : (
              <input
                type="number"
                className="w-24 rounded border border-border bg-background px-2 py-1 text-sm text-foreground"
                min={control.min}
                max={control.max}
                step={control.step ?? 0.05}
                value={Number(values[control.key] ?? control.default ?? 0)}
                onChange={(e) => onChange(control.key, Number(e.target.value))}
              />
            )}
          </label>
        ))}
      </div>
    </div>
  );
}

type GenderFilter = "all" | "female" | "male";

function genderLabel(gender: VoiceCatalogEntry["gender"]): string {
  if (gender === "female") return "Female";
  if (gender === "male") return "Male";
  return "Unspecified";
}

/**
 * Task 14E (compact 20-30+ voice selector + free preview). A single
 * reused <audio> element (via `previewAudioRef`) is the whole mechanism
 * behind "only one voice preview plays at a time" and "switching voices
 * stops the previous preview" - starting a new preview simply reassigns
 * that one element's `src`, which the browser itself stops any prior
 * playback to do; selecting a different voice explicitly pauses it too,
 * since the Preview button below always controls "the currently selected
 * voice," never a specific row. This never touches credits/quotes/jobs -
 * it only ever points <audio> at `getVoicePreviewUrl`, which is a plain
 * authenticated GET that can redirect to a provider sample or stream a
 * mock fixture, but can NEVER create a GenerationQuote/Job/AudioVersion/
 * Artifact or billing-ledger entry (see voice.service.ts's
 * getVoicePreview and voice.controller.ts's previewHandler - the only
 * things this button ever calls into).
 */
function VoiceSelector({
  voices,
  selectedVoiceId,
  onSelect,
}: {
  voices: VoiceCatalogEntry[];
  selectedVoiceId: string;
  onSelect: (voiceId: string) => void;
}) {
  const [search, setSearch] = useState("");
  const [genderFilter, setGenderFilter] = useState<GenderFilter>("all");
  const [previewState, setPreviewState] = useState<{ voiceId: string; status: "loading" | "playing" } | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const previewAudioRef = useRef<HTMLAudioElement | null>(null);

  // Filters/gender chips are only meaningful when the catalog actually
  // carries that metadata - never fabricated just to populate the UI
  // (Task 14E explicit requirement: "do not fabricate gender if provider
  // does not supply it").
  const hasKnownGender = voices.some((v) => v.gender !== "unspecified");

  const filteredVoices = useMemo(() => {
    const q = search.trim().toLowerCase();
    return voices.filter((v) => {
      if (genderFilter !== "all" && v.gender !== genderFilter) return false;
      if (q.length === 0) return true;
      return (
        v.name.toLowerCase().includes(q) ||
        (v.description ?? "").toLowerCase().includes(q) ||
        (v.accent ?? "").toLowerCase().includes(q) ||
        (v.category ?? "").toLowerCase().includes(q)
      );
    });
  }, [voices, search, genderFilter]);

  const selectedVoice = voices.find((v) => v.voiceId === selectedVoiceId) ?? null;

  function stopPreview() {
    previewAudioRef.current?.pause();
    setPreviewState(null);
  }

  function handleSelect(voiceId: string) {
    // A preview, if one is playing, is for the PREVIOUS selection - a new
    // selection ends it, per this task's "switching voices stops the
    // previous preview" requirement.
    stopPreview();
    setPreviewError(null);
    onSelect(voiceId);
  }

  function handleListKeyDown(e: React.KeyboardEvent<HTMLUListElement>) {
    if (filteredVoices.length === 0) return;
    const currentIndex = filteredVoices.findIndex((v) => v.voiceId === selectedVoiceId);
    if (e.key === "ArrowDown") {
      e.preventDefault();
      const next = filteredVoices[Math.min(currentIndex + 1, filteredVoices.length - 1)] ?? filteredVoices[0];
      handleSelect(next.voiceId);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      const prev = filteredVoices[Math.max(currentIndex - 1, 0)] ?? filteredVoices[0];
      handleSelect(prev.voiceId);
    }
  }

  async function handlePreviewToggle() {
    if (!selectedVoice) return;
    if (previewState?.voiceId === selectedVoice.voiceId) {
      // Repeated click on the same voice toggles playback off - never
      // starts a second, overlapping preview request.
      stopPreview();
      return;
    }
    setPreviewError(null);
    setPreviewState({ voiceId: selectedVoice.voiceId, status: "loading" });
    const audio = previewAudioRef.current;
    if (!audio) return;
    try {
      audio.src = getVoicePreviewUrl(selectedVoice.voiceId);
      await audio.play();
      setPreviewState({ voiceId: selectedVoice.voiceId, status: "playing" });
    } catch {
      // Preview failure is user-friendly and strictly local to this
      // control - it must never surface as, or interfere with, a lesson-
      // generation error (Task 14E explicit requirement).
      setPreviewError("Could not play a preview for this voice.");
      setPreviewState(null);
    }
  }

  return (
    <div className="flex flex-col gap-2">
      <label className="text-xs font-medium uppercase tracking-wide text-muted-foreground">Voice</label>

      <div className="relative max-w-sm">
        <IconSearch className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
        <input
          type="text"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search voices..."
          aria-label="Search voices"
          className="w-full rounded border border-border bg-background py-1.5 pl-7 pr-2 text-sm text-foreground"
        />
      </div>

      {hasKnownGender && (
        <div className="flex gap-1.5" role="group" aria-label="Filter voices by gender">
          {(["all", "female", "male"] as GenderFilter[]).map((g) => (
            <button
              key={g}
              type="button"
              aria-pressed={genderFilter === g}
              onClick={() => setGenderFilter(g)}
              className={`rounded-full border px-2.5 py-1 text-xs ${
                genderFilter === g
                  ? "border-primary bg-primary/10 font-medium text-primary"
                  : "border-border text-muted-foreground"
              }`}
            >
              {g === "all" ? "All" : g === "female" ? "Female" : "Male"}
            </button>
          ))}
        </div>
      )}

      {voices.length === 0 ? (
        <p className="text-sm text-muted-foreground">No voices available</p>
      ) : (
        <ul
          role="listbox"
          aria-label="Voices"
          tabIndex={0}
          onKeyDown={handleListKeyDown}
          className="max-h-48 max-w-sm overflow-y-auto rounded-md border border-border"
        >
          {filteredVoices.length === 0 ? (
            <li className="px-3 py-2 text-sm text-muted-foreground">No voices match your search.</li>
          ) : (
            filteredVoices.map((voice) => (
              <li
                key={voice.voiceId}
                role="option"
                aria-selected={voice.voiceId === selectedVoiceId}
                onClick={() => handleSelect(voice.voiceId)}
                className={`flex cursor-pointer items-center justify-between gap-2 border-b border-border px-3 py-1.5 text-sm last:border-b-0 ${
                  voice.voiceId === selectedVoiceId ? "bg-primary/10 font-medium" : "hover:bg-muted/40"
                }`}
              >
                <span className="truncate">{voice.name}</span>
                {voice.gender !== "unspecified" && (
                  <Badge variant="muted" className="shrink-0 text-[10px]">
                    {genderLabel(voice.gender)}
                  </Badge>
                )}
              </li>
            ))
          )}
        </ul>
      )}

      {selectedVoice && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/30 px-3 py-2">
          <div>
            <p className="text-sm font-medium">{selectedVoice.name}</p>
            <p className="text-xs text-muted-foreground">
              {[genderLabel(selectedVoice.gender), selectedVoice.accent, selectedVoice.category]
                .filter((part): part is string => Boolean(part) && part !== "Unspecified")
                .join(" · ") || "No additional details"}
            </p>
          </div>
          {selectedVoice.previewAvailable ? (
            <Button
              size="sm"
              variant="outline"
              onClick={() => void handlePreviewToggle()}
              disabled={previewState?.voiceId === selectedVoice.voiceId && previewState.status === "loading"}
            >
              {previewState?.voiceId === selectedVoice.voiceId
                ? previewState.status === "loading"
                  ? "Loading preview..."
                  : "■ Stop preview"
                : "▶ Preview voice"}
            </Button>
          ) : (
            <span className="text-xs text-muted-foreground">No preview available for this voice</span>
          )}
        </div>
      )}
      {previewError && <p className="text-sm text-danger">{previewError}</p>}

      {/* Single shared element - see this component's own doc comment on why. */}
      <audio
        ref={previewAudioRef}
        className="hidden"
        onEnded={() => setPreviewState(null)}
        onError={() => {
          setPreviewError("Could not play a preview for this voice.");
          setPreviewState(null);
        }}
      />
    </div>
  );
}

function AudioVersionDetails({
  courseId,
  lessonId,
  version,
}: {
  courseId: string;
  lessonId: string;
  version: AudioVersion;
}) {
  const approveVersion = useApproveAudioVersion(courseId, lessonId);
  const { data: historyData } = useAudioVersions(courseId, lessonId);
  const [showHistory, setShowHistory] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const isStale = version.status === "stale";
  const isApprovedOrWaived = version.status === "approved" || version.status === "waived";
  const versions = historyData?.versions ?? [];
  const olderVersions = versions.filter((v) => v.id !== version.id);

  async function handleApprove() {
    setActionError(null);
    try {
      await approveVersion.mutateAsync(version.id);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Could not approve this audio version.");
    }
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <p className="text-sm font-medium">Version {version.version}</p>
        <Badge variant={isApprovedOrWaived ? "success" : isStale ? "warning" : "muted"}>{version.status}</Badge>
        {version.audioFile && (
          <span className="text-xs text-muted-foreground">
            {formatDuration(version.audioFile.durationSeconds)} - {formatBytes(version.audioFile.size)}
          </span>
        )}
      </div>

      {isStale && (
        <div className="flex items-start gap-2 rounded-md border border-warning/30 bg-warning/10 px-3 py-2 text-sm text-warning">
          <IconAlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <p>
            The script this audio was generated from has since changed, so it is no longer current. Regenerate for
            a fresh version - this stale version is kept, never silently fed into anything downstream.
          </p>
        </div>
      )}

      {actionError && <p className="text-sm text-danger">{actionError}</p>}

      {version.audioFile ? (
        <div className="flex flex-col gap-2">
          {/* Native <audio controls> - this is the preview/playback UI;
              Task 14 explicitly rules out a waveform editor. */}
          <audio controls src={getAudioDownloadUrl(courseId, lessonId, version.id)} className="w-full" />
          <div className="flex flex-wrap gap-2">
            <Button size="sm" onClick={() => window.open(getAudioDownloadUrl(courseId, lessonId, version.id), "_blank")}>
              <IconDownload className="h-3.5 w-3.5" /> Download .mp3
            </Button>
            {!isApprovedOrWaived && !isStale && (
              <Button size="sm" variant="outline" disabled={approveVersion.isPending} onClick={handleApprove}>
                <IconCheckCircle className="h-3.5 w-3.5" /> {approveVersion.isPending ? "Approving..." : "Approve audio"}
              </Button>
            )}
          </div>
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">This version has no generated audio file yet.</p>
      )}

      {olderVersions.length > 0 && (
        <>
          <Button size="sm" variant="ghost" className="w-fit" onClick={() => setShowHistory((v) => !v)}>
            <IconRefresh className="h-3.5 w-3.5" /> {showHistory ? "Hide" : "Show"} previous versions (
            {olderVersions.length})
          </Button>
          {showHistory && (
            <ul className="flex flex-col gap-2 border-t border-border pt-3">
              {olderVersions.map((v) => (
                <li key={v.id} className="flex items-center justify-between gap-2 rounded-md border border-border p-2.5">
                  <span className="flex items-center gap-2 text-sm">
                    Version {v.version}
                    <Badge variant={v.status === "approved" || v.status === "waived" ? "success" : "muted"}>
                      {v.status}
                    </Badge>
                  </span>
                  {v.audioFile && (
                    <Button size="sm" variant="outline" onClick={() => window.open(getAudioDownloadUrl(courseId, lessonId, v.id), "_blank")}>
                      <IconDownload className="h-3.5 w-3.5" /> Download
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </div>
  );
}

/**
 * Task 14 (Voice Generation): same self-sufficient-panel shape as
 * LessonSlideDeckPanel one stage further down the pipeline - owns its own
 * readiness gate (Decision 1: an approved/waived ScriptVersion, never
 * merely "current"), reuses useStartGeneration/GenerationJobStatus
 * unchanged for the generic quote -> job -> poll flow (stage: "voice"),
 * and shows the backend-computed estimated credit cost before generation
 * via requestQuote/confirmQuote rather than a frontend-computed estimate.
 */
export function LessonAudioPanel({ courseId, lessonId }: { courseId: string; lessonId: string }) {
  const queryClient = useQueryClient();
  const scriptVersionsQuery = useScriptVersions(courseId, lessonId);
  const { data, isLoading, isError, isFetching } = useCurrentAudioVersion(courseId, lessonId);
  const capabilityQuery = useVoiceCapability();
  const [selectedVoiceId, setSelectedVoiceId] = useState<string>("");
  const [voiceSettings, setVoiceSettings] = useState<Record<string, number | boolean>>({});
  const [quoteError, setQuoteError] = useState<string | null>(null);

  const generation = useStartGeneration(courseId, "voice", {
    onSucceeded: () => queryClient.invalidateQueries({ queryKey: currentAudioKey(courseId, lessonId) }),
  });

  // Task 14D review fix: capabilityQuery.data?.capability.voices only
  // guards `data` being undefined - if `data` exists but `capability`
  // itself is absent/malformed (e.g. a test mock or a future API response
  // shape that doesn't include it), `.voices`/`.controls` on `undefined`
  // throws, crashing this panel and - since it's rendered inside
  // LessonWorkspacePage - every sibling panel (Script/Slides) with it.
  // Null-safe through `capability` itself; never fabricates a capability
  // (voices/controls) when the data is missing - falls back to the same
  // empty-list "no voices available"/"no controls" degraded states this
  // component already renders correctly for an empty capability.
  const voices = capabilityQuery.data?.capability?.voices ?? [];
  const controls = capabilityQuery.data?.capability?.controls ?? [];
  const effectiveVoiceId = selectedVoiceId || voices[0]?.voiceId || "";

  if (scriptVersionsQuery.isLoading || isLoading || capabilityQuery.isLoading) {
    return <Skeleton className="h-32 w-full" />;
  }
  if (scriptVersionsQuery.isError || isError || capabilityQuery.isError) {
    return <p className="text-sm text-danger">Could not load this lesson's audio.</p>;
  }

  const approvedVersionId = scriptVersionsQuery.data?.approvedVersionId ?? null;
  const approvedScriptVersion = approvedVersionId
    ? scriptVersionsQuery.data?.versions.find((v) => v.id === approvedVersionId) ?? null
    : null;
  const scriptReady =
    approvedScriptVersion != null &&
    (approvedScriptVersion.status === "approved" || approvedScriptVersion.status === "waived");

  if (!scriptReady) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>Voice</CardTitle>
          <CardDescription>Narrated audio generation for this lesson.</CardDescription>
        </CardHeader>
        <CardContent>
          <div className="flex items-start gap-2 rounded-md border border-border bg-muted/40 px-3 py-2.5 text-sm text-muted-foreground">
            <IconAlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            <p>Approve the script above before generating audio for this lesson.</p>
          </div>
        </CardContent>
      </Card>
    );
  }

  const version = data?.version ?? null;
  const isFinalizing = generation.job?.status === "succeeded" && (!version || isFetching);

  async function handleRequestQuote() {
    setQuoteError(null);
    if (!effectiveVoiceId) {
      setQuoteError("Select a voice before generating audio.");
      return;
    }
    await generation.requestQuote({
      lessonId,
      voiceId: effectiveVoiceId,
      ...(Object.keys(voiceSettings).length > 0 ? { voiceSettings } : {}),
    });
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Voice</CardTitle>
        <CardDescription>Narrated audio generation, preview, and download for this lesson.</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <div className="flex flex-col gap-2">
          <VoiceSelector voices={voices} selectedVoiceId={effectiveVoiceId} onSelect={setSelectedVoiceId} />

          <VoiceControlsForm
            controls={controls}
            values={voiceSettings}
            onChange={(key, value) => setVoiceSettings((prev) => ({ ...prev, [key]: value }))}
          />

          {quoteError && <p className="text-sm text-danger">{quoteError}</p>}

          {generation.quote ? (
            <div className="flex flex-wrap items-center gap-2 rounded-md border border-primary/30 bg-primary/5 px-3 py-2">
              <p className="text-sm">
                Estimated cost: <span className="font-semibold">{generation.quote.estimatedCredits} credits</span>
              </p>
              <Button size="sm" disabled={generation.isStarting} onClick={() => void generation.confirmQuote()}>
                {generation.isStarting ? "Starting..." : "Confirm & generate"}
              </Button>
              <Button size="sm" variant="ghost" onClick={generation.clearQuote}>
                Cancel
              </Button>
            </div>
          ) : (
            <Button
              variant="outline"
              className="w-fit"
              onClick={() => void handleRequestQuote()}
              disabled={generation.isQuoting || generation.isStarting || generation.isPolling || voices.length === 0}
            >
              <IconMic className="h-4 w-4" />{" "}
              {generation.isQuoting ? "Estimating..." : version ? "Regenerate audio" : "Generate audio"}
            </Button>
          )}
        </div>

        <GenerationJobStatus generation={generation} />

        {isFinalizing && <p className="text-sm text-muted-foreground">Finalizing your narration...</p>}

        {!version && !generation.isPolling && !isFinalizing && (
          <p className="text-sm text-muted-foreground">No audio generated yet for this lesson.</p>
        )}

        {version && <AudioVersionDetails courseId={courseId} lessonId={lessonId} version={version} />}
      </CardContent>
    </Card>
  );
}
