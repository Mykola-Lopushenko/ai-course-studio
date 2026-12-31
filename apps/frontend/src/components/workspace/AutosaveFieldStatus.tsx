import { Button } from "@/components/ui/button";
import type { AutosaveStatus } from "@/hooks/useAutosave";

/**
 * Task 11 (Outline Workspace): the tiny saving/saved/save-failed indicator
 * shown next to every autosaved module/lesson/topic field. Deliberately
 * silent for "idle"/"saved" after a moment - only "pending"/"saving"/
 * "error" need an explicit signal; a permanently-visible "Saved" badge on
 * every field would be noisier than useful.
 */
export function AutosaveFieldStatus({
  status,
  error,
  onRetry,
}: {
  status: AutosaveStatus;
  error?: string | null;
  onRetry?: () => void;
}) {
  if (status === "pending") {
    return <span className="text-[11px] text-muted-foreground">Edited...</span>;
  }
  if (status === "saving") {
    return <span className="text-[11px] text-muted-foreground">Saving...</span>;
  }
  if (status === "saved") {
    return <span className="text-[11px] text-success">Saved</span>;
  }
  if (status === "error") {
    return (
      <span className="inline-flex items-center gap-1.5 text-[11px] text-danger">
        {error ?? "Save failed"}
        {onRetry && (
          <Button size="sm" variant="outline" className="h-6 px-2 text-[11px]" onClick={onRetry}>
            Retry
          </Button>
        )}
      </span>
    );
  }
  return null;
}
