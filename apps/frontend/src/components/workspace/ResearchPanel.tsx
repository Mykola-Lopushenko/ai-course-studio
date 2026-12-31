import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { IconSearch, IconLink, IconCheckCircle, IconX, IconRefresh } from "@/components/icons";
import { useStartGeneration } from "@/hooks/useGeneration";
import { GenerationJobStatus } from "@/components/workspace/GenerationJobStatus";
import { useResearchRuns, researchRunsKey, useDecideClaim, useAdoptClaims } from "@/hooks/useResearch";
import type { Claim, ResearchRun } from "@ai-course-builder/shared";

function ClaimRow({ claim, onDecide, isSaving }: { claim: Claim; onDecide: (reviewStatus: "adopted" | "ignored") => void; isSaving: boolean }) {
  return (
    <li className="flex flex-col gap-2 rounded-md border border-border p-3">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <Badge variant="muted" className="mb-1">
            {claim.type}
          </Badge>
          <p className="text-sm">{claim.text}</p>
        </div>
        <Badge variant={claim.reviewStatus === "adopted" ? "success" : claim.reviewStatus === "ignored" ? "muted" : "warning"} className="shrink-0">
          {claim.reviewStatus}
        </Badge>
      </div>
      {claim.citations.length > 0 && (
        <ul className="flex flex-col gap-1">
          {claim.citations.map((c) => (
            <li key={c.id} className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <IconLink className="h-3 w-3 shrink-0" />
              <a href={c.source.url} target="_blank" rel="noreferrer" className="truncate underline">
                {c.source.title || c.source.url}
              </a>
            </li>
          ))}
        </ul>
      )}
      <div className="flex gap-2">
        <Button size="sm" variant={claim.reviewStatus === "adopted" ? "default" : "outline"} disabled={isSaving} onClick={() => onDecide("adopted")}>
          <IconCheckCircle className="h-3.5 w-3.5" /> Adopt
        </Button>
        <Button size="sm" variant={claim.reviewStatus === "ignored" ? "destructive" : "outline"} disabled={isSaving} onClick={() => onDecide("ignored")}>
          <IconX className="h-3.5 w-3.5" /> Ignore
        </Button>
      </div>
    </li>
  );
}

function RunPanel({ courseId, run }: { courseId: string; run: ResearchRun }) {
  const decideClaim = useDecideClaim(courseId, run.id);
  const adoptClaims = useAdoptClaims(courseId, run.id);

  const adoptedIds = run.claims.filter((c) => c.reviewStatus === "adopted").map((c) => c.id);

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-3">
        <p className="text-sm font-medium">
          Run v{run.version} <Badge variant={run.status === "stale" ? "warning" : "muted"} className="ml-2">{run.status}</Badge>
        </p>
        <Button
          size="sm"
          disabled={adoptedIds.length === 0 || adoptClaims.isPending}
          onClick={() => adoptClaims.mutate(adoptedIds)}
        >
          {adoptClaims.isPending ? "Folding into brief..." : `Fold ${adoptedIds.length} adopted claim(s) into brief`}
        </Button>
      </div>
      {run.status === "stale" && (
        <p className="text-xs text-warning">
          A newer canonical brief has superseded this run - re-run research for up-to-date claims.
        </p>
      )}
      <ul className="flex flex-col gap-2">
        {run.claims.map((claim) => (
          <ClaimRow
            key={claim.id}
            claim={claim}
            isSaving={decideClaim.isPending}
            onDecide={(reviewStatus) => decideClaim.mutate({ claimId: claim.id, reviewStatus })}
          />
        ))}
      </ul>
    </div>
  );
}

export function ResearchPanel({ courseId }: { courseId: string }) {
  const queryClient = useQueryClient();
  const { data, isLoading, isError } = useResearchRuns(courseId);
  // On success, the job itself carries no targetId to fetch directly (see
  // useGeneration.ts's UseStartGenerationOptions doc comment) - invalidating
  // the list query is what pulls in the ResearchRun this job just created,
  // without the panel ever polling or refetching before completion.
  const generation = useStartGeneration(courseId, "research", {
    onSucceeded: () => queryClient.invalidateQueries({ queryKey: researchRunsKey(courseId) }),
  });
  const [showHistory, setShowHistory] = useState(false);

  if (isLoading) {
    return <Skeleton className="h-32 w-full" />;
  }
  if (isError) {
    return <p className="text-sm text-danger">Could not load research runs.</p>;
  }

  const runs = data?.runs ?? [];
  const latestRun = runs[0];
  const olderRuns = runs.slice(1);
  // Covers the gap between the job reaching "succeeded" and the
  // invalidated research-runs query actually resolving with the new run -
  // without this, the panel would briefly (and misleadingly) fall back to
  // "No research run yet" even though the run already exists server-side.
  const isFinalizing = generation.job?.status === "succeeded" && !latestRun;

  return (
    <Card>
      <CardHeader>
        <div className="flex items-center justify-between gap-2">
          <div>
            <CardTitle>Research</CardTitle>
            <CardDescription className="mt-1">
              Market and competitor findings with citations. Entirely optional - you can move on to Strategy without
              running this.
            </CardDescription>
          </div>
          <Badge variant="muted" className="shrink-0">
            Optional
          </Badge>
        </div>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" onClick={() => generation.start()} disabled={generation.isStarting || generation.isPolling}>
            <IconSearch className="h-4 w-4" /> {latestRun ? "Re-run research" : "Start research"}
          </Button>
          {olderRuns.length > 0 && (
            <Button variant="ghost" size="sm" onClick={() => setShowHistory((v) => !v)}>
              <IconRefresh className="h-3.5 w-3.5" /> {showHistory ? "Hide" : "Show"} previous runs ({olderRuns.length})
            </Button>
          )}
        </div>
        <GenerationJobStatus generation={generation} />

        {isFinalizing && (
          <p className="text-sm text-muted-foreground">Finalizing your research run...</p>
        )}

        {!latestRun && !generation.isPolling && !isFinalizing && (
          <p className="text-sm text-muted-foreground">No research run yet.</p>
        )}

        {latestRun && <RunPanel courseId={courseId} run={latestRun} />}

        {showHistory && olderRuns.length > 0 && (
          <div className="flex flex-col gap-4 border-t border-border pt-4">
            {olderRuns.map((run) => (
              <RunPanel key={run.id} courseId={courseId} run={run} />
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
