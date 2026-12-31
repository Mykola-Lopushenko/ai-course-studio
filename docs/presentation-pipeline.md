# Presentation generation & PPTX rendering (Task 7)

This document covers the presentation-rendering layer added on top of Task 6's
slide-deck generation: turning a lesson's structured slide deck into a real,
editable `.pptx` file, storing it, and serving it for download.

## How it fits with Task 6

Task 6 already implemented "presentation generation" in the wider sense: a lesson's approved script is turned into a
validated, versioned, structured `SlideDeckVersion` (slides with titles,
bullets, speaker notes, and a slide-to-script mapping) via the existing
AI-generation quote/job pipeline (`stage: "slides"`). Task 7 does not
duplicate that - it reuses `SlideDeckVersion` as-is and adds the next step:
**rendering** that already-generated, already-validated structured content
into a real PowerPoint file.

Rendering is deliberately **not** run through the AI generation/credit
pipeline. It is a deterministic, non-AI transformation of content that
already exists and was already validated - like `editSlideDeckVersion` and
`restoreSlideDeckVersion` before it, it needs no quote, no job, and spends no
credits.

## Data model

`SlideDeckVersion` (Prisma) gained:

- `pptxArtifactId String? @unique` + a real relation to `Artifact` - the
  rendered file, represented the exact same way an uploaded source file is
  (see Task 3B's `Artifact` model and `sources.service.ts`). Null until the
  first successful render.
- `pptxMimeType String?` / `pptxFileSize Int?` - denormalized off the
  `Artifact` row (same convention as this model's own `courseId` alongside
  `lesson`), purely so every `slides.*` read returns file metadata without an
  extra join. Never user-supplied; always set together with `pptxArtifactId`.
- `pptxRenderedAt DateTime?` - when the current file was rendered.

`Artifact` gained the reverse, optional `slideDeckVersion` relation.

No new top-level model was introduced - a rendered presentation is "a file
attached to an existing, already-versioned `SlideDeckVersion`", not a
separate versioned entity. Rendering never creates a new `SlideDeckVersion`
and never touches `slideJson` - it only ever attaches/replaces the one
Artifact a version points to.

### Shared schema (`packages/shared/src/schemas/slide.ts`)

- `slideLayoutSchema`: a closed enum of the small layout set the renderer
  knows how to draw - `title`, `title_body`, `title_bullets`,
  `section_divider`, `callout`, `two_column`, `summary`. Optional on a slide;
  defaults to `title_bullets` at render time if absent (see
  `pptxgenjsProvider.ts`'s `effectiveLayout`).
- `slideVisualSchema`: `{ kind: "image"|"diagram"|"chart"|"icon",
  description }` - a **visual direction**, not real media. No
  image-generation/sourcing pipeline exists in this repository, so this is
  rendered as an editable placeholder box (see below). Preserved verbatim on
  the slide for a future task to replace with real media.
- `slide.bullets` was relaxed from required (`min(1)`) to optional - a
  title/section-divider/callout slide legitimately carries no bullet list.
  This is a backward-compatible loosening; every already-persisted Task 6
  slide still has bullets and is unaffected.
- `slide.subtitle` - optional short subtitle/kicker line.
- `slideDeckPptxFileSchema` / `SlideDeckVersion.pptxFile` - the wire
  representation of the metadata above (`artifactId`, `mimeType`, `size`,
  `renderedAt`), `null` until rendered. Deliberately carries no storage key
  and no raw bytes - the file itself is only ever retrieved through the
  download endpoint.

## Presentation provider abstraction

`apps/backend/src/providers/presentation/`:

- `types.ts` - `PresentationProvider` interface
  (`renderPresentation(input): Promise<RenderedPresentation>`), the
  `RenderPresentationInput`/`RenderedPresentation` shapes, and
  `PresentationRenderError`. Mirrors `providers/ai/types.ts`'s role: domain
  code depends only on this interface, never on a specific rendering
  library.
- `pptxgenjsProvider.ts` - the only implementation today, backed by
  [PptxGenJS](https://gitbrent.github.io/PptxGenJS/). **All PptxGenJS-specific
  code lives in this one file.** It draws native PowerPoint text boxes,
  bullet lists, and shapes - never a screenshot/image of a slide - so the
  output stays fully editable in PowerPoint/Keynote/Google Slides.
- `registry.ts` - a name-keyed registry (`presentationProviders`,
  `getPresentationProvider(name)`) mirroring `providers/ai/registry.ts`'s
  shape, plus a single default export (`presentationProvider`) mirroring
  `lib/storage/index.ts`'s "one concrete implementation, selected here"
  convention. A future second provider (e.g. a Gamma-backed renderer) is a new file implementing `PresentationProvider`
  plus one new registry entry - `slides.service.ts` would not change.

### Why PptxGenJS

It is the standard, actively-maintained library for generating `.pptx` files
from Node with a real object model (text boxes, shapes, bullets) rather than
an image/screenshot export, which is exactly what "the PowerPoint must remain
editable" requires. No alternative was already present in the repository's
dependencies.

### Layouts, theme, and overflow safeguards

A small, fixed set of layouts (see `slideLayoutSchema` above) is drawn with a
single consistent theme (`THEME` in `pptxgenjsProvider.ts`): a 16:9
(13.333in × 7.5in) slide, a professional font (Calibri), consistent
margins/title positioning, and a footer (lesson title + page number) on
every content slide. Two simple, length-based heuristics guard against
obvious overflow rather than real text measurement: long titles/headlines
shrink one or two font-size steps, and bullet lists with many/long items
shrink their font size - "a reliable simple layout over complicated design
logic," per the task's own guidance.

### Visual placeholders

When a slide carries a `visual` direction, the renderer draws a dashed,
editable placeholder box with the suggestion text (e.g. "Suggested diagram:
Timeline showing the leave process") rather than fetching or generating real
media - no image-generation pipeline exists in this codebase. The
underlying `visual` data is untouched regardless of how it's drawn, so a
later task can replace this box with real, generated/sourced media without
any schema change.

## Storage

Rendered files are stored through the existing `StorageAdapter` abstraction
(`lib/storage/`) - the same one `sources.service.ts` uses for uploaded
files - and recorded as an `Artifact` row (`type: "slide_deck_pptx"`,
`storageKey`, `size`, `mimeType`, `checksum`). No new storage mechanism was
introduced. The correct PowerPoint MIME type
(`application/vnd.openxmlformats-officedocument.presentationml.presentation`)
is used throughout - for the stored `Artifact`, the download response's
`Content-Type`, and denormalized onto `SlideDeckVersion.pptxMimeType`.

Re-rendering an already-rendered version replaces its file: the new
`Artifact` is created and the version's pointer updated inside one
transaction, and the previous `Artifact` row + stored file are then
best-effort deleted (same ordering/cleanup discipline as
`sources.service.ts`'s upload flow).

## API

All under the existing `slides.routes.ts` conventions (ownership checks via
`getOwnedLesson`, `requireAuth`, `csrfProtection` on mutations, `"current"`
registered before `":versionId"` so it is never swallowed as an id):

| Method | Path | Behavior |
| --- | --- | --- |
| `POST` | `/api/courses/:courseId/lessons/:lessonId/slides/:versionId/render` | Renders that exact version's current structured content to `.pptx` and (re-)attaches it. Returns the updated version (with `pptxFile` populated). |
| `POST` | `/api/courses/:courseId/lessons/:lessonId/slides/current/render` | Same, for the lesson's current (highest-version) deck. |
| `GET` | `/api/courses/:courseId/lessons/:lessonId/slides/:versionId/download` | Streams the rendered `.pptx` with the correct `Content-Type`/`Content-Disposition`/`Content-Length`. `404` if that version has never been rendered. |
| `GET` | `/api/courses/:courseId/lessons/:lessonId/slides/current/download` | Same, for the current deck. |

The existing `GET .../slides`, `GET .../slides/current`, `GET
.../slides/:versionId` (Task 6) now also return `pptxFile` (`null` until
rendered).

No separate generation endpoint was added for rendering a *new* slide deck -
that remains the existing `POST /api/generation/.../quotes` + `.../jobs`
pipeline with `stage: "slides"` (Task 6).

## Mock / local development

Nothing about rendering requires an AI provider or credentials - PptxGenJS
runs entirely locally and deterministically from already-persisted
structured content. The mock AI provider's slide-generation output
(`mockProvider.ts`'s `buildSlideDeckOutput`) was additively extended (no
change to slide count/order/ids/mappings, so every Task 6 test is
unaffected) to set `layout: "title"` + a `subtitle` on the opening slide,
`layout: "summary"` on the closing slide, and a `visual` placeholder on the
first section slide - so the full flow (generate with the mock provider →
render with PptxGenJS → download) exercises every layout/placeholder code
path without any external AI credentials.

## Testing locally

```bash
npm install                       # installs pptxgenjs (see "Known limitations" below)
npm run build --workspace=packages/shared
npx prisma migrate dev            # apply the SlideDeckVersion/Artifact schema changes
npm run typecheck --workspace=apps/backend
npm run test --workspace=apps/backend -- presentation.test.ts slides.test.ts
```

To exercise it end-to-end by hand against a running dev server: create a
course, get a lesson to an approved script (Task 5), generate its slide deck
(`stage: "slides"`, Task 6), then `POST .../slides/current/render` and
`GET .../slides/current/download` to get a real `.pptx` you can open in
PowerPoint/Keynote/Google Slides and edit.

## Known MVP limitations

- Only one `PresentationProvider` exists (PptxGenJS). The registry/interface
  are ready for a second (e.g. Gamma), but none is implemented.
- Visual directions are drawn as placeholder boxes only - no image
  generation or sourcing.
- No PDF export, no "Export Center," no presentation theme designer -
  explicitly out of scope for this task.
- A small, fixed set of 7 layouts; no free-form drag-and-drop design.
- The overflow safeguards are length-based heuristics, not real text
  measurement - an unusually long bullet could still be tight on a slide.
- No frontend UI was added for this task (see "Frontend scope" below).

### Frontend scope

This milestone added the backend rendering, storage and download API only. The
lesson page and its slide panel were added later; current code is authoritative.
