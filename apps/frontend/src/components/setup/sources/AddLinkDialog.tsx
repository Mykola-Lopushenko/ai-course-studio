import { useRef, useState } from "react";
import { addSourceLinkSchema } from "@ai-course-builder/shared";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useAddSourceLink } from "@/hooks/useSources";
import { SourceFormDialog } from "@/components/setup/sources/SourceFormDialog";
import { sourceErrorMessage } from "@/components/setup/sources/sourceErrors";

export const MAX_LINK_TITLE_LENGTH = 200;

/**
 * Add link. The request is the existing one - `POST .../sources/link` with `{ url, title? }` (`title` omitted when blank) -
 * and the URL is checked with the shared `addSourceLinkSchema`, the same rule the server applies. The app never fetches
 * the URL; it only stores it.
 */
export function AddLinkDialog({ courseId, open, onClose }: { courseId: string; open: boolean; onClose: () => void }) {
  const addLink = useAddSourceLink(courseId);
  const [url, setUrl] = useState("");
  const [title, setTitle] = useState("");
  const [urlError, setUrlError] = useState<string | null>(null);
  const [titleError, setTitleError] = useState<string | null>(null);
  const [requestError, setRequestError] = useState<string | null>(null);
  // Synchronous guard: a double click can fire twice before the pending state has rendered.
  const submitting = useRef(false);

  function reset() {
    setUrl("");
    setTitle("");
    setUrlError(null);
    setTitleError(null);
    setRequestError(null);
  }

  function validate(): boolean {
    let valid = true;
    if (url.trim() === "") {
      setUrlError("Enter the link's web address.");
      valid = false;
    } else if (!addSourceLinkSchema.shape.url.safeParse(url).success) {
      setUrlError("Enter a valid web address, for example https://example.com/article.");
      valid = false;
    } else {
      setUrlError(null);
    }
    if (title.length > MAX_LINK_TITLE_LENGTH) {
      setTitleError(`Use ${MAX_LINK_TITLE_LENGTH} characters or fewer.`);
      valid = false;
    } else {
      setTitleError(null);
    }
    return valid;
  }

  async function submit() {
    if (submitting.current) return;
    setRequestError(null);
    if (!validate()) return;
    submitting.current = true;
    try {
      await addLink.mutateAsync({ url, title: title || undefined });
      onClose();
    } catch (error) {
      setRequestError(sourceErrorMessage(error, "Couldn't add that link. Check your connection and try again."));
    } finally {
      submitting.current = false;
    }
  }

  return (
    <SourceFormDialog
      open={open}
      title="Add link"
      description="Save a web page the AI can use as background for your course."
      submitLabel="Add link"
      pendingLabel="Adding..."
      pending={addLink.isPending}
      dirty={url.trim() !== "" || title.trim() !== ""}
      discardNoun="link"
      error={requestError}
      onSubmit={() => void submit()}
      onClose={onClose}
      onExitComplete={reset}
    >
      <div className="flex flex-col gap-2">
        <Label htmlFor="source-link-url" className="text-[15px]">
          Web address
        </Label>
        <Input
          id="source-link-url"
          data-autofocus
          type="url"
          inputMode="url"
          autoComplete="off"
          placeholder="https://..."
          value={url}
          onChange={(event) => setUrl(event.target.value)}
          aria-invalid={urlError ? true : undefined}
          aria-describedby={urlError ? "source-link-url-error" : undefined}
        />
        {urlError && (
          <p id="source-link-url-error" className="text-[14px] font-medium text-danger">
            {urlError}
          </p>
        )}
      </div>
      <div className="flex flex-col gap-2">
        <Label htmlFor="source-link-title" className="text-[15px]">
          Title <span className="font-normal text-muted-foreground">(optional)</span>
        </Label>
        <Input
          id="source-link-title"
          autoComplete="off"
          value={title}
          onChange={(event) => setTitle(event.target.value)}
          aria-invalid={titleError ? true : undefined}
          aria-describedby={titleError ? "source-link-title-error" : undefined}
        />
        {titleError && (
          <p id="source-link-title-error" className="text-[14px] font-medium text-danger">
            {titleError}
          </p>
        )}
      </div>
    </SourceFormDialog>
  );
}
