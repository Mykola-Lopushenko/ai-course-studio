import { Badge } from "@/components/ui/badge";
import { IconCheckCircle } from "@/components/icons";
import { versionStatusLabel, type BriefVisionData } from "./briefModel";

const NOT_SPECIFIED = <span className="font-normal text-muted-foreground">Not specified</span>;

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <dt className="text-sm text-muted-foreground">{label}</dt>
      <dd className="break-words text-base font-medium [overflow-wrap:anywhere]">{children}</dd>
    </div>
  );
}

/** Premium Editorial hero. Content comes only from the stored canonical brief - no intake fallback, no generated copy. */
export function BriefVision({
  vision,
  version,
  status,
  discardedAt = null,
  role = null,
}: {
  vision: BriefVisionData;
  /** The USER-FACING version number (the server's `displayNumber`). null = the history could not be read: no number is shown rather than a persisted one that may differ from the other screens. */
  version: number | null;
  status: string;
  discardedAt?: string | null;
  role?: "current_confirmed" | "active_draft" | "discarded_draft" | "superseded" | "other" | null;
}) {
  const { label, tone } = versionStatusLabel(status, { discardedAt, role });
  // Historical versions (discarded, superseded, earlier) are secondary: the same content, quieter heading. Derived from persisted metadata, never from the version number.
  const secondary = discardedAt !== null || role === "discarded_draft" || role === "superseded" || role === "other";
  return (
    <section aria-labelledby="brief-vision-title" data-version-emphasis={secondary ? "secondary" : "primary"} className="flex min-w-0 flex-col gap-6 border-b border-border pb-8">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs font-medium uppercase tracking-[0.14em] text-muted-foreground">Course brief · Course topic</span>
        <Badge variant={tone} className="gap-1 text-xs">
          {status === "approved" ? <IconCheckCircle className="h-3.5 w-3.5" /> : null}
          {label}
        </Badge>
        {version !== null && <span className="text-sm text-muted-foreground">Version {version}</span>}
      </div>
      <div className="flex min-w-0 flex-col gap-3">
        <h2
          id="brief-vision-title"
          className={`break-words text-[clamp(1.75rem,4vw,2.75rem)] font-semibold leading-[1.1] tracking-tight [overflow-wrap:anywhere] ${secondary ? "text-foreground-secondary" : ""}`}
        >
          {vision.title ?? NOT_SPECIFIED}
        </h2>
        {vision.description ? (
          <p className="max-w-prose whitespace-pre-wrap break-words text-lg leading-relaxed text-foreground-secondary [overflow-wrap:anywhere]">{vision.description}</p>
        ) : null}
      </div>
      <dl className="grid grid-cols-1 gap-4 sm:grid-cols-3">
        <Fact label="Duration">{vision.length ?? NOT_SPECIFIED}</Fact>
        <Fact label="Language">{vision.language ?? NOT_SPECIFIED}</Fact>
        <Fact label="Audience expertise level">{vision.expertiseLevel ?? NOT_SPECIFIED}</Fact>
      </dl>
    </section>
  );
}
