import { readFileSync, writeFileSync } from "node:fs";
import { inflateRawSync } from "node:zlib";

/**
 * Offline PPTX structure inspector (no dependencies, no network). Reads the zip central directory and counts what makes
 * a slide editable: text runs inside real shapes, versus full-slide pictures. It reports structure only. It does NOT and
 * cannot verify visual quality: nobody has rendered or opened the slides.
 */
export interface PptxInspection {
  slideCount: number;
  notesSlideCount: number;
  slides: {
    name: string;
    textShapes: number;
    textRuns: number;
    visibleWords: number;
    pictures: number;
    hasSpeakerNotes: boolean;
    /** Native bullet paragraphs (a:buChar). */
    bulletParagraphs: number;
    /** Native shapes that carry no text (accent strips, containers, decoration). */
    textlessShapes: number;
    /** Native connectors with an arrow head (process arrows). */
    arrowConnectors: number;
  }[];
  totalPictures: number;
  mediaFiles: string[];
  corePropertiesText: string;
  editableTextOnEverySlide: boolean;
  anyPictureOnSlide: boolean;
}

function readZip(buf: Buffer): Map<string, Buffer> {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i--)
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  if (eocd < 0) throw new Error("not a zip file");
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const files = new Map<string, Buffer>();
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error("bad central directory");
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nameLen);
    const dataStart = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const raw = buf.subarray(dataStart, dataStart + csize);
    files.set(name, method === 0 ? Buffer.from(raw) : inflateRawSync(raw));
    p += 46 + nameLen + extraLen + commentLen;
  }
  return files;
}

const decode = (s: string): string =>
  s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");

export function inspectPptx(buf: Buffer): PptxInspection {
  const files = readZip(buf);
  const text = (n: string): string => files.get(n)?.toString("utf8") ?? "";
  const slideNames = [...files.keys()]
    .filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n))
    .sort((a, b) => Number(/(\d+)\.xml/.exec(a)![1]) - Number(/(\d+)\.xml/.exec(b)![1]));
  const slides = slideNames.map((name) => {
    const xml = text(name);
    const shapes = xml.match(/<p:sp[ >][\s\S]*?<\/p:sp>/g) ?? [];
    let textShapes = 0;
    let runs = 0;
    let wordCount = 0;
    let textless = 0;
    for (const sp of shapes) {
      const body = /<p:txBody>[\s\S]*?<\/p:txBody>/.exec(sp)?.[0] ?? "";
      const ts = [...body.matchAll(/<a:t>([\s\S]*?)<\/a:t>/g)].map((m) => decode(m[1] ?? ""));
      const joined = ts.join(" ").trim();
      if (joined === "") textless++;
      if (joined !== "") {
        textShapes++;
        runs += ts.length;
        wordCount += joined.split(/\s+/).length;
      }
    }
    const rels = text(name.replace("slides/", "slides/_rels/") + ".rels");
    return {
      name,
      textShapes,
      textRuns: runs,
      visibleWords: wordCount,
      pictures: (xml.match(/<p:pic[ >]/g) ?? []).length,
      hasSpeakerNotes: /notesSlide/.test(rels),
      bulletParagraphs: (xml.match(/<a:buChar /g) ?? []).length,
      textlessShapes: textless,
      arrowConnectors: [...(xml.match(/<p:cxnSp[ >][\s\S]*?<\/p:cxnSp>/g) ?? []), ...shapes].filter(
        (x) => /<a:(tail|head)End type="(triangle|arrow)"/.test(x),
      ).length,
    };
  });
  const media = [...files.keys()].filter((n) => n.startsWith("ppt/media/"));
  return {
    slideCount: slides.length,
    notesSlideCount: [...files.keys()].filter((n) =>
      /^ppt\/notesSlides\/notesSlide\d+\.xml$/.test(n),
    ).length,
    slides,
    totalPictures: slides.reduce((n, s) => n + s.pictures, 0),
    mediaFiles: media,
    corePropertiesText: text("docProps/core.xml") + text("docProps/app.xml"),
    editableTextOnEverySlide: slides.length > 0 && slides.every((s) => s.textShapes > 0),
    anyPictureOnSlide: slides.some((s) => s.pictures > 0),
  };
}

if (require.main === module) {
  const a = process.argv.slice(2);
  const file = a[0];
  const w = a.indexOf("--write");
  if (!file) {
    process.stderr.write(
      "usage: inspect-pptx-editability <file.pptx> [--write <new report.json>]\n",
    );
    process.exitCode = 2;
  } else {
    const r = inspectPptx(readFileSync(file));
    const out = JSON.stringify(r, null, 2) + "\n";
    if (w >= 0 && a[w + 1]) writeFileSync(a[w + 1]!, out, { flag: "wx" });
    else process.stdout.write(out);
  }
}
