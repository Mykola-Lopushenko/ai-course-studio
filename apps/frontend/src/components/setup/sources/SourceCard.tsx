import type { SourceMaterial } from "@ai-course-builder/shared";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { IconAlertTriangle, IconFileText, IconLink, IconTrash, IconUpload } from "@/components/icons";
import { ExpandableText } from "@/components/setup/ExpandableText";
import { formatBytes } from "@/lib/sourceUpload";

/** User-facing status labels. The underlying `status` values are unchanged. */
export const SOURCE_STATUS_LABEL: Record<SourceMaterial["status"], string> = {
  pending: "Processing",
  ready: "Ready",
  failed: "Couldn't process",
};

const STATUS_VARIANT: Record<SourceMaterial["status"], "pending" | "approved" | "danger"> = {
  pending: "pending",
  ready: "approved",
  failed: "danger",
};

const KIND_LABEL: Record<SourceMaterial["kind"], string> = { upload: "File", link: "Link", note: "Note" };

/** The name a source goes by: its title, else its file name / address, else its kind. Never truncated. */
export function sourceDisplayName(source: SourceMaterial): string {
  return source.title?.trim() || source.fileName?.trim() || source.url?.trim() || (source.kind === "note" ? "Note" : "Untitled source");
}

function KindIcon({ kind }: { kind: SourceMaterial["kind"] }) {
  const Icon = kind === "link" ? IconLink : kind === "upload" ? IconUpload : IconFileText;
  return (
    <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
      <Icon aria-hidden="true" className="h-5 w-5" />
    </span>
  );
}

/**
 * One source record, using only what the source response contains: kind, title, file name and size, address, note text,
 * status and failure reason. Titles, file names and addresses wrap instead of being cut; a long note is behind a
 * "Show more" disclosure. `deleteLabel` is the (unique) accessible name of the delete button.
 */
export function SourceCard({ source, deleteLabel, onDelete }: { source: SourceMaterial; deleteLabel: string; onDelete: () => void }) {
  const name = sourceDisplayName(source);
  const size = source.kind === "upload" ? formatBytes(source.fileSize) : null;
  const fileName = source.kind === "upload" && source.fileName && source.fileName !== name ? source.fileName : null;

  return (
    <li className="flex items-start gap-3 py-4">
      <KindIcon kind={source.kind} />
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <div className="flex flex-col gap-1.5">
          <p className="break-words text-[16px] font-medium leading-snug">{name}</p>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-[14px] text-muted-foreground">
            {name !== KIND_LABEL[source.kind] && <span>{KIND_LABEL[source.kind]}</span>}
            {size && <span>{size}</span>}
            <Badge variant={STATUS_VARIANT[source.status]} className="text-[13px]">
              {SOURCE_STATUS_LABEL[source.status]}
            </Badge>
          </div>
        </div>
        {fileName && <p className="break-all text-[14px] text-muted-foreground">{fileName}</p>}
        {source.kind === "link" && source.url && source.url !== name && <p className="break-all text-[14px] text-muted-foreground">{source.url}</p>}
        {source.kind === "note" && source.noteText && (
          <ExpandableText text={source.noteText} className="text-[14px] leading-relaxed text-foreground-secondary" clampClassName="line-clamp-3" />
        )}
        {source.status === "failed" && (
          <p className="flex items-start gap-2 text-[14px] text-danger">
            <IconAlertTriangle aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0" />
            <span className="break-words">{source.failureReason?.trim() || "This source couldn't be processed."}</span>
          </p>
        )}
      </div>
      <Button type="button" variant="ghost" size="icon" aria-label={deleteLabel} onClick={onDelete} className="shrink-0">
        <IconTrash aria-hidden="true" className="h-5 w-5" />
      </Button>
    </li>
  );
}
