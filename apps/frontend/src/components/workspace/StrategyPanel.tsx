import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Textarea } from "@/components/ui/textarea";
import { Skeleton } from "@/components/ui/skeleton";
import { IconSliders, IconCheckCircle, IconEdit, IconAlertTriangle } from "@/components/icons";
import { useStartGeneration } from "@/hooks/useGeneration";
import { GenerationJobStatus } from "@/components/workspace/GenerationJobStatus";
import {
  useStrategyVersions,
  strategyVersionsKey,
  useEditStrategyOption,
  useSelectStrategyOption,
  useApproveStrategyVersion,
  useWaiveStrategyVersion,
} from "@/hooks/useStrategy";
import type { StrategyOption, StrategyVersion } from "@ai-course-builder/shared";

// Humanized labels + display order for the known, documented
// StrategyOptionContent fields (strategy.ts's strategyOptionContentSchema).
// This mirrors the canonical-brief summary's approach: render the real
// schema fields with readable labels, not raw object keys.
const STRATEGY_FIELD_LABELS: Record<string, string> = {
  depth: "Depth",
  format: "Format",
  duration: "Duration",
  targetLearner: "Target learner",
  promise: "Promise",
  differentiator: "Differentiator",
  pricingHypothesis: "Pricing hypothesis",
  assumptions: "Assumptions",
  risks: "Risks",
};

const STRATEGY_FIELD_ORDER = [
  "depth",
  "format",
  "duration",
  "targetLearner",
  "promise",
  "differentiator",
  "pricingHypothesis",
  "assumptions",
  "risks",
];

function StrategyFieldValue({ value }: { value: unknown }) {
  if (Array.isArray(value)) {
    if (value.length === 0) return <span className="text-muted-foreground">None</span>;
    return (
      <ul className="list-disc space-y-1 pl-5">
        {value.map((item, idx) => (
          <li key={idx}>{String(item)}</li>
        ))}
      </ul>
    );
  }
  if (value === undefined || value === null || value === "") {
    return <span className="text-muted-foreground">Not specified</span>;
  }
  return <>{String(value)}</>;
}

/**
 * "Outline-ready" is computed client-side from the version's own
 * approvalStatus (approved or waived both qualify - see
 * strategy.ts's doc comment on strategyApprovalStatusSchema) rather than a
 * separate backend field, per the approved Task 3B design.
 */
function isOutlineReady(version: StrategyVersion | undefined): boolean {
  return version?.approvalStatus === "approved" || version?.approvalStatus === "waived";
}

function OptionCard({
  option,
  isSelected,
  onSelect,
  onEdit,
  isSaving,
  disabled,
}: {
  option: StrategyOption;
  isSelected: boolean;
  onSelect: () => void;
  onEdit: (content: Record<string, unknown>) => void;
  isSaving: boolean;
  disabled: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const content = option.editedContentJson ?? option.generatedContentJson;
  const [editText, setEditText] = useState(JSON.stringify(content, null, 2));

  const presentKeys = STRATEGY_FIELD_ORDER.filter((k) => (content as Record<string, unknown>)[k] !== undefined);
  const extraKeys = Object.keys(content).filter((k) => !presentKeys.includes(k));

  return (
    <div
      className={`flex flex-col gap-4 rounded-md border p-4 ${isSelected ? "border-primary bg-primary/5" : "border-border"}`}
    >
      <div className="flex items-center justify-between gap-2">
        <p className="text-base font-semibold">{option.label}</p>
        <div className="flex gap-2">
          {isSelected && <Badge variant="default">Selected</Badge>}
          {option.editedContentJson && <Badge variant="muted">Edited</Badge>}
        </div>
      </div>

      {editing ? (
        <div className="flex flex-col gap-2">
          <Textarea value={editText} onChange={(e) => setEditText(e.target.value)} className="font-mono text-xs" rows={8} />
          <div className="flex gap-2">
            <Button
              size="sm"
              disabled={isSaving}
              onClick={() => {
                try {
                  onEdit(JSON.parse(editText) as Record<string, unknown>);
                  setEditing(false);
                } catch {
                  // Keep the textarea open so the user can fix invalid JSON.
                }
              }}
            >
              Save
            </Button>
            <Button size="sm" variant="outline" onClick={() => setEditing(false)}>
              Cancel
            </Button>
          </div>
        </div>
      ) : (
        <>
          <dl className="flex flex-col gap-3">
            {presentKeys.map((key) => (
              <div key={key}>
                <dt className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                  {STRATEGY_FIELD_LABELS[key] ?? key}
                </dt>
                <dd className="mt-1 text-sm leading-relaxed text-foreground">
                  <StrategyFieldValue value={(content as Record<string, unknown>)[key]} />
                </dd>
              </div>
            ))}
            {extraKeys.map((key) => (
              <div key={key}>
                <dt className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                  {STRATEGY_FIELD_LABELS[key] ?? key}
                </dt>
                <dd className="mt-1 text-sm leading-relaxed text-foreground">
                  <StrategyFieldValue value={(content as Record<string, unknown>)[key]} />
                </dd>
              </div>
            ))}
          </dl>
          <div className="flex gap-2">
            <Button size="sm" variant={isSelected ? "default" : "outline"} disabled={disabled} onClick={onSelect}>
              <IconCheckCircle className="h-3.5 w-3.5" /> {isSelected ? "Selected" : "Select"}
            </Button>
            <Button size="sm" variant="outline" disabled={disabled} onClick={() => setEditing(true)}>
              <IconEdit className="h-3.5 w-3.5" /> Edit
            </Button>
          </div>
        </>
      )}
    </div>
  );
}

function VersionPanel({ courseId, version }: { courseId: string; version: StrategyVersion }) {
  const editOption = useEditStrategyOption(courseId, version.id);
  const selectOption = useSelectStrategyOption(courseId, version.id);
  const approveVersion = useApproveStrategyVersion(courseId, version.id);
  const waiveVersion = useWaiveStrategyVersion(courseId, version.id);
  const [actionError, setActionError] = useState<string | null>(null);

  const isStale = version.approvalStatus === "stale";
  const readOnly = version.approvalStatus === "approved" || version.approvalStatus === "waived" || isStale;

  async function handleApprove() {
    setActionError(null);
    try {
      await approveVersion.mutateAsync();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Could not approve this strategy.");
    }
  }

  async function handleWaive() {
    setActionError(null);
    try {
      await waiveVersion.mutateAsync();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Could not waive staleness for this strategy.");
    }
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <p className="text-sm font-medium">Version {version.version}</p>
        <Badge
          variant={
            version.approvalStatus === "approved" || version.approvalStatus === "waived"
              ? "success"
              : version.approvalStatus === "stale"
                ? "warning"
                : "muted"
          }
        >
          {version.approvalStatus}
        </Badge>
        {isOutlineReady(version) && <Badge variant="default">Outline-ready</Badge>}
      </div>

      {isStale && (
        <div className="flex items-start gap-2 rounded-md border border-warning/30 bg-warning/10 px-3 py-2 text-sm text-warning">
          <IconAlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <div className="flex flex-col gap-2">
            <p>
              The canonical brief changed after this strategy was approved, so it is no longer outline-ready. Waive
              the staleness to proceed with it as-is, or re-run strategy generation for a fresh version.
            </p>
            <Button size="sm" variant="outline" className="w-fit" disabled={waiveVersion.isPending} onClick={handleWaive}>
              {waiveVersion.isPending ? "Waiving..." : "Waive and keep this strategy"}
            </Button>
          </div>
        </div>
      )}

      {actionError && <p className="text-sm text-danger">{actionError}</p>}

      <div className="grid gap-4 lg:grid-cols-2">
        {version.options.map((option) => (
          <OptionCard
            key={option.id}
            option={option}
            isSelected={version.selectedOptionId === option.id}
            disabled={readOnly || selectOption.isPending}
            isSaving={editOption.isPending}
            onSelect={() => selectOption.mutate(option.id)}
            onEdit={(editedContentJson) => editOption.mutate({ optionId: option.id, editedContentJson })}
          />
        ))}
      </div>

      {version.approvalStatus !== "approved" && version.approvalStatus !== "waived" && !isStale && (
        <Button
          className="w-fit"
          disabled={!version.selectedOptionId || approveVersion.isPending}
          onClick={handleApprove}
        >
          {approveVersion.isPending ? "Approving..." : "Approve strategy"}
        </Button>
      )}
    </div>
  );
}

export function StrategyPanel({ courseId }: { courseId: string }) {
  const queryClient = useQueryClient();
  const { data, isLoading, isError, isFetching } = useStrategyVersions(courseId);
  // On success, invalidate the strategy-versions query so the newly
  // generated (or re-generated) StrategyVersion/options actually show up -
  // see useGeneration.ts's onSucceeded doc comment and ResearchPanel for the
  // same pattern. isFetching (not just "!latestVersion") also covers a
  // re-run: the previous version stays cached and visible while this
  // refetch is in flight.
  const generation = useStartGeneration(courseId, "strategy", {
    onSucceeded: () => queryClient.invalidateQueries({ queryKey: strategyVersionsKey(courseId) }),
  });

  if (isLoading) {
    return <Skeleton className="h-32 w-full" />;
  }
  if (isError) {
    return <p className="text-sm text-danger">Could not load strategy versions.</p>;
  }

  const versions = data?.versions ?? [];
  const latestVersion = versions[0];
  const isFinalizing = generation.job?.status === "succeeded" && (!latestVersion || isFetching);

  return (
    <Card>
      <CardHeader>
        <CardTitle>Strategy</CardTitle>
        <CardDescription>
          Positioning options for the course. Select and approve one to unlock outlining.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" onClick={() => generation.start()} disabled={generation.isStarting || generation.isPolling}>
            <IconSliders className="h-4 w-4" /> {latestVersion ? "Re-run strategy" : "Start strategy generation"}
          </Button>
        </div>
        <GenerationJobStatus generation={generation} />

        {isFinalizing && (
          <p className="text-sm text-muted-foreground">Finalizing your strategy...</p>
        )}

        {!latestVersion && !generation.isPolling && !isFinalizing && (
          <p className="text-sm text-muted-foreground">No strategy generated yet.</p>
        )}

        {latestVersion && <VersionPanel courseId={courseId} version={latestVersion} />}
      </CardContent>
    </Card>
  );
}
