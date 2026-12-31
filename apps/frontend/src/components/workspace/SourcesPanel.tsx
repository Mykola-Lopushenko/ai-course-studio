import { useRef, useState } from "react";
import type { SourceMaterial } from "@ai-course-builder/shared";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { IconFileText, IconLink, IconRefresh } from "@/components/icons";
import { AddLinkDialog } from "@/components/setup/sources/AddLinkDialog";
import { AddNoteDialog } from "@/components/setup/sources/AddNoteDialog";
import { DeleteSourceDialog } from "@/components/setup/sources/DeleteSourceDialog";
import { SourceCard, sourceDisplayName } from "@/components/setup/sources/SourceCard";
import { UploadFileButton } from "@/components/setup/sources/UploadFileButton";
import { sourceErrorMessage } from "@/components/setup/sources/sourceErrors";
import { useDeleteSource, useSourceMaterials, useUploadSource, fileToBase64 } from "@/hooks/useSources";
import { checkUploadFile, MAX_UPLOAD_SIZE_TEXT, SUPPORTED_FORMATS_TEXT } from "@/lib/sourceUpload";

const NOTE_SNIPPET_LENGTH = 40;

/** What a source is called in a delete confirmation and in its delete button: a note has no title, so it is named by its start. */
function deleteSubject(source: SourceMaterial): string {
  if (source.kind === "note") {
    const text = (source.noteText ?? "").replace(/\s+/g, " ").trim();
    const snippet = text.length > NOTE_SNIPPET_LENGTH ? `${text.slice(0, NOTE_SNIPPET_LENGTH)}…` : text;
    return snippet ? `Note: ${snippet}` : "Note";
  }
  return `${source.kind === "link" ? "Link" : "File"}: ${sourceDisplayName(source)}`;
}

/** Accessible names of the delete buttons: unique even when two sources share a name ("(1 of 2)"). */
function deleteLabels(sources: SourceMaterial[]): Map<string, string> {
  const subjects = sources.map(deleteSubject);
  const totals = new Map<string, number>();
  for (const subject of subjects) totals.set(subject, (totals.get(subject) ?? 0) + 1);
  const seen = new Map<string, number>();
  const labels = new Map<string, string>();
  sources.forEach((source, index) => {
    const subject = subjects[index];
    const total = totals.get(subject) ?? 1;
    const position = (seen.get(subject) ?? 0) + 1;
    seen.set(subject, position);
    labels.set(source.id, total > 1 ? `Delete ${subject} (${position} of ${total})` : `Delete ${subject}`);
  });
  return labels;
}

/**
 * Setup > Sources & materials: add a link, add a note or upload a file, and review / delete what was added. All of it uses
 * the existing source hooks and endpoints unchanged (the list query, the add link / note / upload mutations and delete,
 * each invalidating the same list query); the list is fetched once and never polled. Transient form state lives in the
 * dialogs; nothing is stored globally. Only sources whose status is Ready are included in brief analysis.
 */
export function SourcesPanel({ courseId }: { courseId: string }) {
  const { data, isLoading, isError, refetch, isFetching } = useSourceMaterials(courseId);
  const uploadSource = useUploadSource(courseId);
  const deleteSource = useDeleteSource(courseId);

  const [linkOpen, setLinkOpen] = useState(false);
  const [noteOpen, setNoteOpen] = useState(false);

  const [uploadingName, setUploadingName] = useState<string | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const uploadInFlight = useRef(false);

  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<SourceMaterial | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const deleteInFlight = useRef(false);

  const sources = data?.sources ?? [];
  const labels = deleteLabels(sources);
  const uploading = uploadingName !== null || uploadSource.isPending;

  async function handleFileSelected(file: File) {
    if (uploadInFlight.current) return;
    setUploadError(null);
    const check = checkUploadFile(file);
    if (!check.ok) {
      setUploadError(check.message);
      return;
    }
    uploadInFlight.current = true;
    setUploadingName(file.name);
    try {
      let dataBase64: string;
      try {
        dataBase64 = await fileToBase64(file);
      } catch {
        setUploadError("Couldn't read that file. Try choosing it again.");
        return;
      }
      await uploadSource.mutateAsync({ fileName: file.name, mimeType: check.mimeType, dataBase64 });
    } catch (error) {
      setUploadError(sourceErrorMessage(error, "Couldn't upload that file. Check your connection and try again."));
    } finally {
      uploadInFlight.current = false;
      setUploadingName(null);
    }
  }

  function askToDelete(source: SourceMaterial) {
    setDeleteError(null);
    setDeleteTarget(source);
    setDeleteOpen(true);
  }

  async function confirmDelete() {
    if (!deleteTarget || deleteInFlight.current) return;
    deleteInFlight.current = true;
    setDeleteError(null);
    try {
      await deleteSource.mutateAsync(deleteTarget.id);
      setDeleteOpen(false);
    } catch (error) {
      // The confirmation stays open with the source named, so the user can retry or cancel.
      setDeleteError(sourceErrorMessage(error, "Couldn't delete this source. Try again."));
    } finally {
      deleteInFlight.current = false;
    }
  }

  return (
    <section aria-labelledby="sources-heading" className="flex flex-col gap-6">
      <div className="flex flex-col gap-2">
        <h2 id="sources-heading" className="text-[24px] font-semibold leading-tight">
          Sources &amp; materials
        </h2>
        <p className="text-[16px] leading-relaxed text-foreground-secondary">
          Add links, notes or files for the AI to use when it analyzes your brief.
        </p>
        <p className="text-[14px] text-muted-foreground">Only sources marked Ready are included in brief analysis.</p>
      </div>

      <div className="flex flex-col gap-3">
        <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap">
          <Button type="button" onClick={() => setLinkOpen(true)} className="w-full sm:w-auto">
            <IconLink aria-hidden="true" className="h-4 w-4" />
            Add link
          </Button>
          <Button type="button" variant="outline" onClick={() => setNoteOpen(true)} className="w-full sm:w-auto">
            <IconFileText aria-hidden="true" className="h-4 w-4" />
            Add note
          </Button>
          <UploadFileButton pending={uploading} onFileSelected={(file) => void handleFileSelected(file)} />
        </div>
        <p className="text-[14px] text-muted-foreground">
          Files: {SUPPORTED_FORMATS_TEXT}, up to {MAX_UPLOAD_SIZE_TEXT}.
        </p>
        <div role="status" aria-live="polite" className="text-[14px] text-muted-foreground">
          {uploadingName ? `Uploading ${uploadingName}...` : null}
        </div>
        {uploadError && (
          <p role="alert" className="rounded-md border border-danger/30 bg-danger/10 px-3 py-2.5 text-[14px] text-danger">
            {uploadError}
          </p>
        )}
      </div>

      {isLoading ? (
        <div role="status">
          <span className="sr-only">Loading sources</span>
          <Skeleton className="h-24 w-full" />
        </div>
      ) : isError ? (
        <div role="alert" className="flex flex-col items-start gap-3 rounded-lg border border-danger/30 bg-danger/10 p-4">
          <p className="text-[16px] text-danger">Couldn&apos;t load your sources.</p>
          <Button type="button" variant="outline" disabled={isFetching} onClick={() => void refetch()}>
            <IconRefresh aria-hidden="true" className="h-4 w-4" />
            {isFetching ? "Retrying..." : "Try again"}
          </Button>
        </div>
      ) : sources.length === 0 ? (
        <div className="flex flex-col gap-1 rounded-lg border border-dashed border-border p-6">
          <p className="text-[18px] font-semibold">No sources yet</p>
          <p className="text-[14px] text-muted-foreground">Add a link, a note or a file to get started.</p>
        </div>
      ) : (
        <ul className="divide-y divide-border rounded-lg border border-border bg-surface px-4">
          {sources.map((source) => (
            <SourceCard
              key={source.id}
              source={source}
              deleteLabel={labels.get(source.id) ?? "Delete source"}
              onDelete={() => askToDelete(source)}
            />
          ))}
        </ul>
      )}

      <AddLinkDialog courseId={courseId} open={linkOpen} onClose={() => setLinkOpen(false)} />
      <AddNoteDialog courseId={courseId} open={noteOpen} onClose={() => setNoteOpen(false)} />
      <DeleteSourceDialog
        open={deleteOpen}
        sourceLabel={deleteTarget ? deleteSubject(deleteTarget) : ""}
        pending={deleteSource.isPending}
        error={deleteError}
        onCancel={() => setDeleteOpen(false)}
        onConfirm={() => void confirmDelete()}
        onExitComplete={() => {
          setDeleteTarget(null);
          setDeleteError(null);
        }}
      />
    </section>
  );
}
