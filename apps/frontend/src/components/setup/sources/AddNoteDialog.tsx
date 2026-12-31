import { useRef, useState } from "react";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { useAddSourceNote } from "@/hooks/useSources";
import { SourceFormDialog } from "@/components/setup/sources/SourceFormDialog";
import { sourceErrorMessage } from "@/components/setup/sources/sourceErrors";

/** `addSourceNoteSchema.noteText` limit (shared/schemas/sources.ts). */
export const MAX_NOTE_LENGTH = 10000;

/**
 * Add note. The request is the existing one - `POST .../sources/note` with `{ noteText }` and nothing else (no title and no
 * new metadata). The text is sent exactly as typed; blank or whitespace-only notes are not submitted.
 */
export function AddNoteDialog({ courseId, open, onClose }: { courseId: string; open: boolean; onClose: () => void }) {
  const addNote = useAddSourceNote(courseId);
  const [noteText, setNoteText] = useState("");
  const [noteError, setNoteError] = useState<string | null>(null);
  const [requestError, setRequestError] = useState<string | null>(null);
  const submitting = useRef(false);

  function reset() {
    setNoteText("");
    setNoteError(null);
    setRequestError(null);
  }

  async function submit() {
    if (submitting.current) return;
    setRequestError(null);
    if (noteText.trim() === "") {
      setNoteError("Write a note before adding it.");
      return;
    }
    if (noteText.length > MAX_NOTE_LENGTH) {
      setNoteError(`Notes can be up to ${MAX_NOTE_LENGTH.toLocaleString("en-US")} characters. This one is ${noteText.length.toLocaleString("en-US")}.`);
      return;
    }
    setNoteError(null);
    submitting.current = true;
    try {
      await addNote.mutateAsync({ noteText });
      onClose();
    } catch (error) {
      setRequestError(sourceErrorMessage(error, "Couldn't add that note. Check your connection and try again."));
    } finally {
      submitting.current = false;
    }
  }

  return (
    <SourceFormDialog
      open={open}
      title="Add note"
      description="Write or paste text the AI can use as background for your course."
      submitLabel="Add note"
      pendingLabel="Adding..."
      pending={addNote.isPending}
      dirty={noteText.trim() !== ""}
      discardNoun="note"
      error={requestError}
      onSubmit={() => void submit()}
      onClose={onClose}
      onExitComplete={reset}
    >
      <div className="flex flex-col gap-2">
        <Label htmlFor="source-note-text" className="text-[15px]">
          Note
        </Label>
        <Textarea
          id="source-note-text"
          data-autofocus
          rows={6}
          value={noteText}
          onChange={(event) => setNoteText(event.target.value)}
          aria-invalid={noteError ? true : undefined}
          aria-describedby={noteError ? "source-note-text-error" : undefined}
          className="min-h-40"
        />
        {noteError && (
          <p id="source-note-text-error" className="text-[14px] font-medium text-danger">
            {noteError}
          </p>
        )}
      </div>
    </SourceFormDialog>
  );
}
