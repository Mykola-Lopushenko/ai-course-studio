import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { useOutlineVersions, useRestoreOutlineVersion } from "@/hooks/useOutline";

/**
 * Task 10/11 (Outline Workspace), decision 11: version-history list +
 * restore action. Restoring forks a brand-new draft from the chosen past
 * version (outline.service.ts's restoreOutlineVersion/forkDraftFromCurrent)
 * - it never mutates history in place, so every row (including the one
 * just restored FROM) keeps showing its own original version number.
 */
export function OutlineVersionHistory({ courseId, currentVersionId }: { courseId: string; currentVersionId: string }) {
  const { data, isLoading } = useOutlineVersions(courseId);
  const restore = useRestoreOutlineVersion(courseId);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);

  const versions = [...(data?.versions ?? [])].sort((a, b) => b.version - a.version);

  async function handleRestore(versionId: string) {
    setError(null);
    try {
      await restore.mutateAsync(versionId);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not restore that version.");
    }
  }

  if (isLoading || versions.length <= 1) return null;

  return (
    <div className="flex flex-col gap-2 border-t border-border pt-3">
      <Button
        size="sm"
        variant="ghost"
        className="w-fit"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        {open ? "Hide" : "Show"} version history ({versions.length})
      </Button>
      {error && <p className="text-sm text-danger">{error}</p>}
      {open && (
        <ul className="flex flex-col gap-2">
          {versions.map((v) => (
            <li key={v.id} className="flex items-center justify-between gap-2 rounded-md border border-border p-2.5">
              <span className="flex items-center gap-2 text-sm">
                Version {v.version}
                <Badge variant={v.id === currentVersionId ? "success" : "muted"}>
                  {v.id === currentVersionId ? "current" : v.status}
                </Badge>
              </span>
              {v.id !== currentVersionId && (
                <Button size="sm" variant="outline" disabled={restore.isPending} onClick={() => handleRestore(v.id)}>
                  Restore
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
