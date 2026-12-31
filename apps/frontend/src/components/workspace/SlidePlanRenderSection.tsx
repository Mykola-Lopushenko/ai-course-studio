import { useRef, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import {
  IconAlertTriangle,
  IconCheckCircle,
  IconDownload,
  IconLoader,
  IconRefresh,
} from "@/components/icons";
import {
  slidePlanPreviewImageUrl,
  useDownloadSlidePlanRender,
  useRenderSlidePlan,
  useSlidePlanRenderPreview,
  useSlidePlanRenderStatus,
} from "@/hooks/useSlidePlans";
import {
  describeSlidePlanError,
  formatFileSize,
  renderBlockedText,
  type SlidePlanRenderCurrency,
  type SlidePlanRenderListItem,
  type SlidePlanRenderView,
} from "@/lib/slide-plans";

/**
 * Slide Plan v2: rendered presentation (A4-R2). Shows the server's answer about this plan's saved PPTX and lets the
 * user render it, download exactly the saved file, and look at the actual rendered slides.
 *
 * Nothing here decides what is current, renderable or available: the status comes from the server, which re-verifies the
 * plan and the stored file. The preview images are the server's rasterisation of the saved PPTX (never drawn from the
 * plan JSON), shown with plain <img> tags that carry the session cookie. There is no cancel control because nothing
 * here can be cancelled: rendering and preview generation are single server calls.
 */

type Notice = { kind: "success" | "error"; text: string } | null;

const CURRENCY_LABEL: Record<SlidePlanRenderCurrency, string> = {
  CURRENT: "Current",
  UNAVAILABLE: "File unavailable",
  SUPERSEDED: "Superseded",
  STALE: "Plan stale",
};
const CURRENCY_VARIANT: Record<
  SlidePlanRenderCurrency,
  "success" | "danger" | "warning" | "muted"
> = {
  CURRENT: "success",
  UNAVAILABLE: "danger",
  SUPERSEDED: "muted",
  STALE: "warning",
};

const when = (iso: string) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
};

function NoticeLine({ notice }: { notice: Notice }) {
  if (!notice) return null;
  return (
    <p
      role={notice.kind === "error" ? "alert" : "status"}
      className={`text-sm ${notice.kind === "error" ? "text-danger" : "text-success"}`}
    >
      {notice.text}
    </p>
  );
}

function SlidePreviewGallery({
  courseId,
  lessonId,
  planId,
  render,
}: {
  courseId: string;
  lessonId: string;
  planId: string;
  render: SlidePlanRenderView;
}) {
  const preview = useSlidePlanRenderPreview(courseId, lessonId, planId, render.id);
  const [selected, setSelected] = useState(1);
  const [broken, setBroken] = useState<Set<number>>(new Set());
  const url = (i: number) => slidePlanPreviewImageUrl(courseId, lessonId, planId, render.id, i);

  if (preview.isPending)
    return (
      <div role="status" aria-label="Generating slide previews" className="flex flex-col gap-2">
        <p className="flex items-center gap-1.5 text-sm text-muted-foreground">
          <IconLoader className="h-4 w-4 animate-spin" /> Generating slide previews from the saved
          presentation… this can take a few seconds the first time.
        </p>
        <Skeleton className="aspect-video w-full max-w-xl" />
      </div>
    );

  if (preview.isError)
    return (
      <div className="flex flex-col gap-2">
        <p role="alert" className="text-sm text-danger">
          {describeSlidePlanError(preview.error, "preview")}
        </p>
        <div>
          <Button variant="outline" size="sm" onClick={() => void preview.refetch()}>
            <IconRefresh className="h-4 w-4" /> Retry preview
          </Button>
        </div>
      </div>
    );

  const slides = preview.data.slides;
  if (slides.length === 0)
    return (
      <p className="text-sm text-muted-foreground">This presentation has no slides to preview.</p>
    );
  const current = slides.some((s) => s.index === selected) ? selected : slides[0]!.index;
  const markBroken = (i: number) => setBroken((prev) => new Set(prev).add(i));

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        {broken.has(current) ? (
          <div
            role="alert"
            className="flex aspect-video w-full max-w-xl items-center justify-center rounded-md border border-danger/50 bg-danger/5 p-4 text-center text-sm text-danger"
          >
            Slide {current} could not be loaded. Reload the page to try again.
          </div>
        ) : (
          <img
            key={current}
            src={url(current)}
            alt={`Slide ${current} of ${slides.length}, rendered from the saved presentation`}
            className="aspect-video w-full max-w-xl rounded-md border border-border bg-muted object-contain"
            onError={() => markBroken(current)}
          />
        )}
        <p className="text-xs text-muted-foreground">
          Slide {current} of {slides.length}
        </p>
      </div>
      <ul aria-label="Slide thumbnails" className="flex flex-wrap gap-2">
        {slides.map((s) => (
          <li key={s.index}>
            <button
              type="button"
              aria-label={`Show slide ${s.index}`}
              aria-pressed={s.index === current}
              onClick={() => setSelected(s.index)}
              className={`block w-28 overflow-hidden rounded border bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary ${
                s.index === current ? "border-primary ring-1 ring-primary" : "border-border"
              }`}
            >
              {broken.has(s.index) ? (
                <span className="flex aspect-video items-center justify-center text-xs text-danger">
                  {s.index}: failed
                </span>
              ) : (
                <img
                  src={url(s.index)}
                  alt=""
                  loading="lazy"
                  className="aspect-video w-full object-cover"
                  onError={() => markBroken(s.index)}
                />
              )}
              <span className="block px-1 py-0.5 text-center text-xs text-muted-foreground">
                {s.index}
              </span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function SlidePlanRenderSection({
  courseId,
  lessonId,
  planId,
}: {
  courseId: string;
  lessonId: string;
  planId: string;
}) {
  const status = useSlidePlanRenderStatus(courseId, lessonId, planId);
  const renderMut = useRenderSlidePlan(courseId, lessonId, planId);
  const downloadMut = useDownloadSlidePlanRender(courseId, lessonId, planId);
  const inFlight = useRef(false);
  const [renderNotice, setRenderNotice] = useState<Notice>(null);
  const [downloadNotice, setDownloadNotice] = useState<Notice>(null);

  function renderPptx() {
    if (inFlight.current) return;
    inFlight.current = true;
    setRenderNotice(null);
    renderMut.mutate(undefined, {
      onSuccess: (out) =>
        setRenderNotice({
          kind: "success",
          text: out.reused
            ? "This presentation was already rendered; the saved file was reused and nothing new was created."
            : "Presentation rendered and saved.",
        }),
      onError: (err) =>
        setRenderNotice({ kind: "error", text: describeSlidePlanError(err, "render") }),
      onSettled: () => {
        inFlight.current = false;
      },
    });
  }

  function download(renderId: string) {
    if (downloadMut.isPending) return;
    setDownloadNotice(null);
    downloadMut.mutate(renderId, {
      onSuccess: (out) =>
        setDownloadNotice({ kind: "success", text: `Download started: ${out.fileName}` }),
      onError: (err) => {
        setDownloadNotice({ kind: "error", text: describeSlidePlanError(err, "download") });
        // A 410 means the file vanished: re-read so the section shows the unavailable state.
        void status.refetch();
      },
    });
  }

  const data = status.data;
  const rendering = renderMut.isPending;
  const downloadButton = (r: SlidePlanRenderView, label = "Download PPTX") => (
    <Button
      variant="outline"
      size="sm"
      disabled={downloadMut.isPending}
      onClick={() => download(r.id)}
      aria-label={label === "Download PPTX" ? label : `${label} (${when(r.createdAt)})`}
    >
      {downloadMut.isPending && downloadMut.variables === r.id ? (
        <IconLoader className="h-4 w-4 animate-spin" />
      ) : (
        <IconDownload className="h-4 w-4" />
      )}
      {downloadMut.isPending && downloadMut.variables === r.id ? "Downloading…" : label}
    </Button>
  );
  const renderButton = (label: string) => (
    <Button disabled={rendering} onClick={renderPptx}>
      {rendering ? (
        <>
          <IconLoader className="h-4 w-4 animate-spin" /> Rendering…
        </>
      ) : (
        label
      )}
    </Button>
  );
  const history: SlidePlanRenderListItem[] = (data?.renders ?? []).filter(
    (r) => r.id !== data?.current?.id,
  );

  return (
    <section
      aria-labelledby="sp-render"
      className="flex flex-col gap-3 rounded-md border border-border p-3"
    >
      <div className="flex flex-wrap items-center gap-2">
        <h4 id="sp-render" className="text-sm font-semibold">
          Rendered presentation
        </h4>
        {data?.state === "CURRENT" && <Badge variant="success">Current</Badge>}
      </div>

      {status.isPending && (
        <div role="status" aria-label="Loading render status" className="flex flex-col gap-2">
          <Skeleton className="h-4 w-64" />
          <Skeleton className="h-9 w-32" />
        </div>
      )}

      {status.isError && (
        <div className="flex flex-col gap-2">
          <p role="alert" className="text-sm text-danger">
            {describeSlidePlanError(status.error, "render-status")}
          </p>
          <div>
            <Button variant="outline" size="sm" onClick={() => void status.refetch()}>
              <IconRefresh className="h-4 w-4" /> Retry
            </Button>
          </div>
        </div>
      )}

      {data?.state === "NOT_RENDERABLE" && data.blocked && (
        <p className="flex items-start gap-1.5 text-sm text-muted-foreground">
          <IconAlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          {renderBlockedText(data.blocked)}
        </p>
      )}

      {data?.state === "READY_TO_RENDER" && (
        <>
          <p className="text-sm text-muted-foreground">
            This approved plan has not been rendered yet. Rendering saves an editable PowerPoint
            file you can download and preview. It does not change the plan or call any paid service.
          </p>
          <div>{renderButton("Render PPTX")}</div>
        </>
      )}

      {data?.state === "UNAVAILABLE" && (
        <>
          <p role="alert" className="flex items-start gap-1.5 text-sm text-warning">
            <IconAlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            The saved presentation file is missing or failed its integrity check, so it cannot be
            downloaded or previewed. Render again to create a fresh copy of this approved plan.
          </p>
          <div>{renderButton("Render PPTX again")}</div>
        </>
      )}

      {data?.state === "CURRENT" && data.current && (
        <>
          <p className="flex items-center gap-1.5 text-sm text-success">
            <IconCheckCircle className="h-4 w-4" /> This presentation matches the approved plan.
          </p>
          <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
            <dt>Slides</dt>
            <dd>{data.current.slideCount}</dd>
            <dt>Size</dt>
            <dd>{formatFileSize(data.current.artifact.size)}</dd>
            <dt>Rendered</dt>
            <dd>{when(data.current.createdAt)}</dd>
          </dl>
          <div className="flex flex-wrap gap-2">{downloadButton(data.current)}</div>
          <h5 className="text-sm font-medium">Slide preview</h5>
          <p className="text-xs text-muted-foreground">
            Images of the saved presentation file itself, as LibreOffice draws it. PowerPoint may
            differ slightly.
          </p>
          <SlidePreviewGallery
            key={data.current.id}
            courseId={courseId}
            lessonId={lessonId}
            planId={planId}
            render={data.current}
          />
        </>
      )}

      <NoticeLine notice={renderNotice} />
      <NoticeLine notice={downloadNotice} />

      {history.length > 0 && (
        <details className="text-sm">
          <summary className="cursor-pointer text-xs font-medium text-muted-foreground">
            Earlier renders ({history.length})
          </summary>
          <ul className="mt-2 space-y-2">
            {history.map((r) => (
              <li
                key={r.id}
                className="flex flex-wrap items-center gap-2 rounded border border-border px-2 py-1.5"
              >
                <Badge variant={CURRENCY_VARIANT[r.currency]}>{CURRENCY_LABEL[r.currency]}</Badge>
                <span className="text-xs text-muted-foreground">
                  {when(r.createdAt)} · {r.slideCount} slides · {formatFileSize(r.artifact.size)}
                </span>
                {r.currency !== "UNAVAILABLE" && downloadButton(r, "Download this version")}
              </li>
            ))}
          </ul>
          <p className="mt-1 text-xs text-muted-foreground">
            Earlier renders are history, not the current presentation. They are kept for reference.
          </p>
        </details>
      )}
    </section>
  );
}
