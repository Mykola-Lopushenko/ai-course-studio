import { useRef } from "react";
import type { ChangeEvent } from "react";
import { Button } from "@/components/ui/button";
import { IconUpload } from "@/components/icons";
import { UPLOAD_ACCEPT } from "@/lib/sourceUpload";

/**
 * "Upload file": a real, focusable button that opens the native file picker (it clicks the visually removed input, so
 * Enter / Space work and the control is in the Tab order - unlike the previous label around a `display:none` input).
 *
 * It only reports what the user picked. Cancelling the picker produces no change event with a file, which is ignored
 * silently. The input is cleared after every selection so choosing the same file again (for example after a failure)
 * fires a new change. While `pending` the button ignores activation (it keeps focus and shows its busy state).
 */
export function UploadFileButton({ pending, onFileSelected }: { pending: boolean; onFileSelected: (file: File) => void }) {
  const inputRef = useRef<HTMLInputElement>(null);

  function handleChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    onFileSelected(file);
  }

  return (
    <>
      <Button
        type="button"
        variant="outline"
        loading={pending}
        onClick={() => inputRef.current?.click()}
        className="w-full sm:w-auto"
      >
        {!pending && <IconUpload aria-hidden="true" className="h-4 w-4" />}
        {pending ? "Uploading..." : "Upload file"}
      </Button>
      <input
        ref={inputRef}
        data-testid="source-file-input"
        type="file"
        accept={UPLOAD_ACCEPT}
        className="hidden"
        tabIndex={-1}
        aria-hidden="true"
        onChange={handleChange}
      />
    </>
  );
}
