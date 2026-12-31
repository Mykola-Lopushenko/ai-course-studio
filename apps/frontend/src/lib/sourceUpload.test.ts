import { describe, expect, it } from "vitest";
import { ALLOWED_UPLOAD_MIME_TYPES, MAX_UPLOAD_SIZE_BYTES as SHARED_MAX } from "@ai-course-builder/shared";
import {
  MAX_UPLOAD_FILE_NAME_LENGTH,
  MAX_UPLOAD_SIZE_BYTES,
  SUPPORTED_UPLOAD_MIME_TYPES,
  UPLOAD_ACCEPT,
  checkUploadFile,
  formatBytes,
} from "./sourceUpload";

const file = (name: string, type: string, size = 100) => ({ name, type, size });

describe("upload constants come from the shared contract", () => {
  it("uses the shared size limit and allow-list", () => {
    expect(MAX_UPLOAD_SIZE_BYTES).toBe(SHARED_MAX);
    expect(MAX_UPLOAD_SIZE_BYTES).toBe(26214400);
    expect([...SUPPORTED_UPLOAD_MIME_TYPES]).toEqual([...ALLOWED_UPLOAD_MIME_TYPES]);
    expect([...SUPPORTED_UPLOAD_MIME_TYPES]).toEqual([
      "application/pdf",
      "text/plain",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      "image/png",
      "image/jpeg",
    ]);
  });

  it("builds the picker's accept list from extensions and the shared MIME types", () => {
    const accept = UPLOAD_ACCEPT.split(",");
    for (const extension of [".pdf", ".txt", ".docx", ".pptx", ".png", ".jpg", ".jpeg"]) expect(accept).toContain(extension);
    for (const mime of ALLOWED_UPLOAD_MIME_TYPES) expect(accept).toContain(mime);
  });
});

describe("checkUploadFile", () => {
  it.each([...ALLOWED_UPLOAD_MIME_TYPES])("accepts a file declared as %s and sends that type", (type) => {
    expect(checkUploadFile(file("anything.bin", type))).toEqual({ ok: true, mimeType: type });
  });

  it("does not reject a supported file only because the browser reported no type: it resolves the type from the extension", () => {
    expect(checkUploadFile(file("notes.txt", ""))).toEqual({ ok: true, mimeType: "text/plain" });
    expect(checkUploadFile(file("deck.PPTX", ""))).toEqual({
      ok: true,
      mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    });
    expect(checkUploadFile(file("report.docx", "application/octet-stream"))).toEqual({
      ok: true,
      mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    });
    expect(checkUploadFile(file("scan.jpeg", ""))).toEqual({ ok: true, mimeType: "image/jpeg" });
    expect(checkUploadFile(file("scan.JPG", ""))).toEqual({ ok: true, mimeType: "image/jpeg" });
    // Only the last extension counts, whatever the earlier dots.
    expect(checkUploadFile(file("notes.v2.final.TXT", ""))).toEqual({ ok: true, mimeType: "text/plain" });
    expect(checkUploadFile(file("report.pdf.docx", ""))).toEqual({
      ok: true,
      mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    });
  });

  it("leaves an ambiguous file with an unknown extension to the server instead of rejecting it", () => {
    expect(checkUploadFile(file("README", ""))).toEqual({ ok: true, mimeType: "application/octet-stream" });
    expect(checkUploadFile(file("archive.xyz", "application/octet-stream"))).toEqual({ ok: true, mimeType: "application/octet-stream" });
  });

  it("definitively rejects a specific browser-declared type that is not on the allow-list", () => {
    for (const [name, type] of [
      ["clip.mp4", "video/mp4"],
      ["data.csv", "text/csv"],
      ["page.md", "text/markdown"],
      ["x.zip", "application/zip"],
    ]) {
      const result = checkUploadFile(file(name, type));
      expect(result.ok, name).toBe(false);
      if (!result.ok) expect(result.message).toContain("PDF, DOCX, PPTX, TXT, PNG or JPEG");
    }
  });

  it("accepts a file of exactly the limit and rejects one byte more, naming the limit", () => {
    expect(checkUploadFile(file("big.pdf", "application/pdf", MAX_UPLOAD_SIZE_BYTES)).ok).toBe(true);
    const over = checkUploadFile(file("big.pdf", "application/pdf", MAX_UPLOAD_SIZE_BYTES + 1));
    expect(over.ok).toBe(false);
    if (!over.ok) expect(over.message).toContain("25 MB");
  });

  it("rejects an empty file", () => {
    const result = checkUploadFile(file("empty.txt", "text/plain", 0));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toContain("empty");
  });

  it("rejects a file name the endpoint would refuse, and accepts one at the limit", () => {
    const longName = `${"a".repeat(MAX_UPLOAD_FILE_NAME_LENGTH)}.pdf`;
    expect(checkUploadFile(file(longName, "application/pdf")).ok).toBe(false);
    const atLimit = `${"a".repeat(MAX_UPLOAD_FILE_NAME_LENGTH - 4)}.pdf`;
    expect(atLimit).toHaveLength(MAX_UPLOAD_FILE_NAME_LENGTH);
    expect(checkUploadFile(file(atLimit, "application/pdf")).ok).toBe(true);
  });
});

describe("formatBytes", () => {
  it("formats sizes and returns null when there is nothing to show", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(2048)).toBe("2.0 KB");
    expect(formatBytes(5 * 1024 * 1024)).toBe("5.0 MB");
    expect(formatBytes(0)).toBeNull();
    expect(formatBytes(null)).toBeNull();
    expect(formatBytes(undefined)).toBeNull();
  });
});
