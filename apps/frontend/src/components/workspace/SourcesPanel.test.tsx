import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeClient } from "../../../tests/shellHelpers";
import { COURSE, sourceFixture, stubSourcesApi, type SourcesApiConfig } from "../../../tests/sourcesHelpers";
import { MAX_UPLOAD_SIZE_BYTES } from "@/lib/sourceUpload";
import { SourcesPanel } from "./SourcesPanel";

let api: ReturnType<typeof stubSourcesApi>;

afterEach(() => {
  expect(api.unexpected, "requests the test did not allow").toEqual([]);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function setup(config: SourcesApiConfig = {}) {
  api = stubSourcesApi(config);
  return render(
    <QueryClientProvider client={makeClient()}>
      <MemoryRouter>
        <SourcesPanel courseId={COURSE} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const openLink = () => fireEvent.click(screen.getByRole("button", { name: "Add link" }));
const openNote = () => fireEvent.click(screen.getByRole("button", { name: "Add note" }));
const linkDialog = () => screen.getByRole("dialog", { name: "Add link" });
const noteDialog = () => screen.getByRole("dialog", { name: "Add note" });
const dialogGone = () => waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
const fileInput = () => screen.getByTestId("source-file-input") as HTMLInputElement;
const pick = (file: File) => fireEvent.change(fileInput(), { target: { files: [file] } });
const makeFile = (name: string, type: string, content = "hello") => new File([content], name, { type });
const escape = () => fireEvent.keyDown(window, { key: "Escape" });
const listCalls = () => api.calls("GET");

describe("SourcesPanel list states", () => {
  it("shows a loading status, then the empty state", async () => {
    setup({ hold: ["list"] });
    expect(screen.getByText("Loading sources")).toBeInTheDocument();
    await waitFor(() => expect(listCalls()).toHaveLength(1));
    api.release("list");
    expect(await screen.findByText("No sources yet")).toBeInTheDocument();
    expect(screen.queryByText("Loading sources")).toBeNull();
    expect(screen.getByText("Add a link, a note or a file to get started.")).toBeInTheDocument();
  });

  it("shows a readable error with a retry that refetches the list", async () => {
    const config: SourcesApiConfig = { fail: { list: 500 }, failMessage: "internal stack trace here" };
    setup(config);
    const alert = await screen.findByRole("alert");
    expect(within(alert).getByText("Couldn't load your sources.")).toBeInTheDocument();
    expect(screen.queryByText(/stack trace/)).toBeNull();

    config.fail = {};
    fireEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("No sources yet")).toBeInTheDocument();
    expect(listCalls()).toHaveLength(2);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("explains which sources are used and what can be uploaded", async () => {
    setup();
    await screen.findByText("No sources yet");
    expect(screen.getByText("Only sources marked Ready are included in brief analysis.")).toBeInTheDocument();
    expect(screen.getByText("Files: PDF, DOCX, PPTX, TXT, PNG or JPEG, up to 25 MB.")).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 2, name: "Sources & materials" })).toBeInTheDocument();
  });

  it("lists every kind of source with only the metadata the response carries, and the user-facing statuses", async () => {
    const longName = "Quarterly planning report with an extremely long file name that has to wrap instead of being cut off.pdf";
    setup({
      sources: [
        sourceFixture({ id: "a", kind: "link", title: "Background article", url: "https://a.example/some/long/path", status: "pending" }),
        sourceFixture({ id: "b", kind: "upload", url: null, title: longName, fileName: longName, fileSize: 2 * 1024 * 1024, mimeType: "application/pdf", status: "ready" }),
        sourceFixture({ id: "c", kind: "note", url: null, title: null, noteText: "Remember the pricing section", status: "ready" }),
        sourceFixture({ id: "d", kind: "link", title: "Broken page", url: "https://d.example", status: "failed", failureReason: "The page returned a 404" }),
      ],
    });
    await screen.findByText("Background article");
    const items = screen.getAllByRole("listitem");
    expect(items).toHaveLength(4);

    expect(within(items[0]).getByText("Processing")).toBeInTheDocument();
    expect(within(items[0]).getByText("https://a.example/some/long/path")).toBeInTheDocument();
    expect(within(items[0]).getByText("Link")).toBeInTheDocument();

    expect(within(items[1]).getByText("Ready")).toBeInTheDocument();
    expect(within(items[1]).getByText("2.0 MB")).toBeInTheDocument();
    expect(within(items[1]).getByText("File")).toBeInTheDocument();

    expect(within(items[2]).getByText("Remember the pricing section")).toBeInTheDocument();
    expect(within(items[2]).getByText("Ready")).toBeInTheDocument();

    expect(within(items[3]).getByText("Couldn't process")).toBeInTheDocument();
    expect(within(items[3]).getByText("The page returned a 404")).toBeInTheDocument();

    // Raw status words are never shown.
    for (const raw of ["pending", "ready", "failed"]) expect(screen.queryByText(raw)).toBeNull();
  });

  it("shows a complete long file name that wraps instead of being truncated", async () => {
    const longName = "An extremely long uploaded document name that must remain fully available to the reader.docx";
    setup({ sources: [sourceFixture({ kind: "upload", url: null, title: longName, fileName: longName, fileSize: 1024 })] });
    const title = await screen.findByText(longName);
    expect(title.className).toContain("break-words");
    expect(title.className).not.toContain("truncate");
  });

  it("gives a failed source a default reason when the server sent none", async () => {
    setup({ sources: [sourceFixture({ status: "failed", failureReason: null })] });
    expect(await screen.findByText("This source couldn't be processed.")).toBeInTheDocument();
  });

  it("keeps a long note available behind Show more", async () => {
    const note = `${"Notes about the course audience. ".repeat(20)}Final sentence.`;
    setup({ sources: [sourceFixture({ kind: "note", url: null, title: null, noteText: note })] });
    expect(await screen.findByText(note)).toBeInTheDocument();
    const toggle = screen.getByRole("button", { name: "Show more" });
    fireEvent.click(toggle);
    expect(screen.getByRole("button", { name: "Show less" })).toHaveAttribute("aria-expanded", "true");
  });

  it("gives every delete button a unique, descriptive name, even for sources that share a name", async () => {
    setup({
      sources: [
        sourceFixture({ id: "a", title: "Same name" }),
        sourceFixture({ id: "b", title: "Same name" }),
        sourceFixture({ id: "c", kind: "upload", url: null, title: "slides.pptx", fileName: "slides.pptx", fileSize: 10 }),
        sourceFixture({ id: "d", kind: "note", url: null, title: null, noteText: "A short note" }),
      ],
    });
    await screen.findAllByText("Same name");
    const names = screen.getAllByRole("button", { name: /^Delete / }).map((button) => button.getAttribute("aria-label"));
    expect(names).toEqual(["Delete Link: Same name (1 of 2)", "Delete Link: Same name (2 of 2)", "Delete File: slides.pptx", "Delete Note: A short note"]);
    expect(new Set(names).size).toBe(names.length);
  });
});

describe("Add link", () => {
  it("opens a labelled dialog with the first field focused", async () => {
    setup();
    await screen.findByText("No sources yet");
    openLink();
    const dialog = await screen.findByRole("dialog", { name: "Add link" });
    expect(within(dialog).getByLabelText("Web address")).toBeInTheDocument();
    expect(within(dialog).getByLabelText(/^Title/)).toBeInTheDocument();
    await waitFor(() => expect(within(dialog).getByLabelText("Web address")).toHaveFocus());
  });

  it("shows inline messages and sends nothing for an empty or invalid address", async () => {
    setup();
    await screen.findByText("No sources yet");
    openLink();
    const dialog = await screen.findByRole("dialog", { name: "Add link" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Add link" }));
    expect(within(dialog).getByText("Enter the link's web address.")).toBeInTheDocument();
    expect(within(dialog).getByLabelText("Web address")).toHaveAttribute("aria-invalid", "true");

    fireEvent.change(within(dialog).getByLabelText("Web address"), { target: { value: "not a link" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Add link" }));
    expect(within(dialog).getByText("Enter a valid web address, for example https://example.com/article.")).toBeInTheDocument();
    expect(api.calls("POST")).toHaveLength(0);
  });

  it("rejects a title over the shared limit without a request", async () => {
    setup();
    await screen.findByText("No sources yet");
    openLink();
    const dialog = await screen.findByRole("dialog", { name: "Add link" });
    fireEvent.change(within(dialog).getByLabelText("Web address"), { target: { value: "https://ok.example" } });
    fireEvent.change(within(dialog).getByLabelText(/^Title/), { target: { value: "x".repeat(201) } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Add link" }));
    expect(within(dialog).getByText("Use 200 characters or fewer.")).toBeInTheDocument();
    expect(api.calls("POST")).toHaveLength(0);
  });

  it("sends the existing payload, closes only after success, refreshes the list and resets for next time", async () => {
    setup();
    await screen.findByText("No sources yet");
    openLink();
    let dialog = await screen.findByRole("dialog", { name: "Add link" });
    fireEvent.change(within(dialog).getByLabelText("Web address"), { target: { value: "https://new.example/page" } });
    fireEvent.change(within(dialog).getByLabelText(/^Title/), { target: { value: "My title" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Add link" }));

    await dialogGone();
    expect(api.calls("POST", "/link")).toHaveLength(1);
    expect(api.calls("POST", "/link")[0].body).toEqual({ url: "https://new.example/page", title: "My title" });
    expect(await screen.findByText("My title")).toBeInTheDocument();
    await waitFor(() => expect(listCalls()).toHaveLength(2));

    openLink();
    dialog = await screen.findByRole("dialog", { name: "Add link" });
    await waitFor(() => expect(within(dialog).getByLabelText("Web address")).toHaveValue(""));
    expect(within(dialog).getByLabelText(/^Title/)).toHaveValue("");
  });

  it("omits a blank title from the payload", async () => {
    setup();
    await screen.findByText("No sources yet");
    openLink();
    const dialog = await screen.findByRole("dialog", { name: "Add link" });
    fireEvent.change(within(dialog).getByLabelText("Web address"), { target: { value: "https://only-url.example" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Add link" }));
    await dialogGone();
    expect(api.calls("POST", "/link")[0].body).toEqual({ url: "https://only-url.example" });
  });

  it("keeps the dialog and the typed values after a rejected request, shows the server's message, and allows a retry", async () => {
    const config: SourcesApiConfig = { fail: { link: 400 }, failMessage: "That address cannot be used" };
    setup(config);
    await screen.findByText("No sources yet");
    openLink();
    const dialog = await screen.findByRole("dialog", { name: "Add link" });
    fireEvent.change(within(dialog).getByLabelText("Web address"), { target: { value: "https://blocked.example" } });
    fireEvent.change(within(dialog).getByLabelText(/^Title/), { target: { value: "Blocked" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Add link" }));

    expect(await within(dialog).findByText("That address cannot be used")).toBeInTheDocument();
    expect(within(dialog).getByRole("alert")).toBeInTheDocument();
    expect(within(dialog).getByLabelText("Web address")).toHaveValue("https://blocked.example");
    expect(within(dialog).getByLabelText(/^Title/)).toHaveValue("Blocked");
    expect(within(dialog).getByRole("button", { name: "Add link" })).not.toBeDisabled();

    config.fail = {};
    fireEvent.click(within(dialog).getByRole("button", { name: "Add link" }));
    await dialogGone();
    expect(api.calls("POST", "/link")).toHaveLength(2);
  });

  it("replaces a server-side failure with a generic message", async () => {
    setup({ fail: { link: 500 }, failMessage: "database exploded: stack trace" });
    await screen.findByText("No sources yet");
    openLink();
    const dialog = await screen.findByRole("dialog", { name: "Add link" });
    fireEvent.change(within(dialog).getByLabelText("Web address"), { target: { value: "https://x.example" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Add link" }));
    expect(await within(dialog).findByText("Couldn't add that link. Check your connection and try again.")).toBeInTheDocument();
    expect(screen.queryByText(/database exploded/)).toBeNull();
  });

  it("allows one submission while pending and blocks every way of dismissing the dialog", async () => {
    setup({ hold: ["link"] });
    await screen.findByText("No sources yet");
    openLink();
    const dialog = await screen.findByRole("dialog", { name: "Add link" });
    fireEvent.change(within(dialog).getByLabelText("Web address"), { target: { value: "https://slow.example" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Add link" }));
    await waitFor(() => expect(api.calls("POST", "/link")).toHaveLength(1));

    const pendingButton = within(dialog).getByRole("button", { name: "Adding..." });
    expect(pendingButton).toBeDisabled();
    fireEvent.click(pendingButton);
    fireEvent.submit(dialog.querySelector("form") as HTMLFormElement);
    expect(within(dialog).getByRole("button", { name: "Cancel" })).toBeDisabled();
    expect(within(dialog).getByRole("button", { name: "Close Add link" })).toBeDisabled();
    escape();
    fireEvent.click(screen.getByTestId("dialog-scrim"));
    expect(screen.getByRole("dialog", { name: "Add link" })).toBeInTheDocument();
    expect(screen.queryByRole("dialog", { name: "Discard this link?" })).toBeNull();
    expect(api.calls("POST", "/link")).toHaveLength(1);

    api.release("link");
    await dialogGone();
    expect(api.calls("POST", "/link")).toHaveLength(1);
  });

  it("closes immediately when nothing was typed", async () => {
    setup();
    await screen.findByText("No sources yet");
    openLink();
    const dialog = await screen.findByRole("dialog", { name: "Add link" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await dialogGone();
    expect(api.calls("POST")).toHaveLength(0);
  });

  it.each([
    ["the Cancel button", () => fireEvent.click(within(linkDialog()).getByRole("button", { name: "Cancel" }))],
    ["the close button", () => fireEvent.click(within(linkDialog()).getByRole("button", { name: "Close Add link" }))],
    ["Escape", () => escape()],
    ["the backdrop", () => fireEvent.click(screen.getByTestId("dialog-scrim"))],
  ])("never silently discards typed input: %s asks first, and Keep editing returns to the form", async (_name, dismiss) => {
    setup();
    await screen.findByText("No sources yet");
    openLink();
    const dialog = await screen.findByRole("dialog", { name: "Add link" });
    fireEvent.change(within(dialog).getByLabelText("Web address"), { target: { value: "https://typed.example" } });

    dismiss();
    const confirm = await screen.findByRole("dialog", { name: "Discard this link?" });
    expect(within(confirm).getByRole("button", { name: "Discard" })).toBeInTheDocument();
    fireEvent.click(within(confirm).getByRole("button", { name: "Keep editing" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Discard this link?" })).toBeNull());
    expect(screen.getByRole("dialog", { name: "Add link" })).toBeInTheDocument();
    expect(within(linkDialog()).getByLabelText("Web address")).toHaveValue("https://typed.example");
    expect(api.calls("POST")).toHaveLength(0);
  });

  it("closes only the confirmation on Escape, and discards (without a request) when confirmed", async () => {
    setup();
    await screen.findByText("No sources yet");
    screen.getByRole("button", { name: "Add link" }).focus();
    openLink();
    const dialog = await screen.findByRole("dialog", { name: "Add link" });
    fireEvent.change(within(dialog).getByLabelText("Web address"), { target: { value: "https://typed.example" } });

    escape();
    await screen.findByRole("dialog", { name: "Discard this link?" });
    escape();
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Discard this link?" })).toBeNull());
    expect(screen.getByRole("dialog", { name: "Add link" })).toBeInTheDocument();

    fireEvent.click(within(linkDialog()).getByRole("button", { name: "Close Add link" }));
    const confirm = await screen.findByRole("dialog", { name: "Discard this link?" });
    fireEvent.click(within(confirm).getByRole("button", { name: "Discard" }));
    await dialogGone();
    expect(api.calls("POST")).toHaveLength(0);
    // Focus returns to the control that opened the form (not to the page fallback).
    await waitFor(() => expect(screen.getByRole("button", { name: "Add link" })).toHaveFocus());

    openLink();
    await screen.findByRole("dialog", { name: "Add link" });
    await waitFor(() => expect(within(linkDialog()).getByLabelText("Web address")).toHaveValue(""));
  });
});

describe("Add note", () => {
  const typeNote = (value: string) => fireEvent.change(within(noteDialog()).getByLabelText("Note"), { target: { value } });
  const submitNote = () => fireEvent.click(within(noteDialog()).getByRole("button", { name: "Add note" }));

  it("opens a labelled multiline field with focus", async () => {
    setup();
    await screen.findByText("No sources yet");
    openNote();
    await screen.findByRole("dialog", { name: "Add note" });
    const field = within(noteDialog()).getByLabelText("Note");
    expect(field.tagName).toBe("TEXTAREA");
    await waitFor(() => expect(field).toHaveFocus());
  });

  it("rejects an empty or whitespace-only note and a note over the shared limit, without a request", async () => {
    setup();
    await screen.findByText("No sources yet");
    openNote();
    await screen.findByRole("dialog", { name: "Add note" });
    submitNote();
    expect(within(noteDialog()).getByText("Write a note before adding it.")).toBeInTheDocument();
    typeNote("   \n  ");
    submitNote();
    expect(within(noteDialog()).getByText("Write a note before adding it.")).toBeInTheDocument();
    typeNote("x".repeat(10001));
    submitNote();
    expect(within(noteDialog()).getByText("Notes can be up to 10,000 characters. This one is 10,001.")).toBeInTheDocument();
    expect(api.calls("POST")).toHaveLength(0);
  });

  it("sends only { noteText }, exactly as typed, then closes, refreshes the list and resets", async () => {
    setup();
    await screen.findByText("No sources yet");
    openNote();
    await screen.findByRole("dialog", { name: "Add note" });
    typeNote("  First line\nSecond line  ");
    submitNote();
    await dialogGone();
    expect(api.calls("POST", "/note")).toHaveLength(1);
    expect(api.calls("POST", "/note")[0].body).toEqual({ noteText: "  First line\nSecond line  " });
    await waitFor(() => expect(listCalls()).toHaveLength(2));
    expect(await screen.findByText(/First line/)).toBeInTheDocument();

    openNote();
    await screen.findByRole("dialog", { name: "Add note" });
    await waitFor(() => expect(within(noteDialog()).getByLabelText("Note")).toHaveValue(""));
  });

  it("keeps the dialog and text after a failure and shows a visible error", async () => {
    setup({ fail: { note: 400 }, failMessage: "That note is not allowed" });
    await screen.findByText("No sources yet");
    openNote();
    await screen.findByRole("dialog", { name: "Add note" });
    typeNote("My draft note");
    submitNote();
    expect(await within(noteDialog()).findByText("That note is not allowed")).toBeInTheDocument();
    expect(within(noteDialog()).getByLabelText("Note")).toHaveValue("My draft note");
  });

  it("prevents a duplicate submission and dismissal while pending", async () => {
    setup({ hold: ["note"] });
    await screen.findByText("No sources yet");
    openNote();
    await screen.findByRole("dialog", { name: "Add note" });
    typeNote("Slow note");
    submitNote();
    await waitFor(() => expect(api.calls("POST", "/note")).toHaveLength(1));
    const pendingButton = within(noteDialog()).getByRole("button", { name: "Adding..." });
    expect(pendingButton).toBeDisabled();
    fireEvent.click(pendingButton);
    fireEvent.submit(noteDialog().querySelector("form") as HTMLFormElement);
    escape();
    fireEvent.click(screen.getByTestId("dialog-scrim"));
    expect(screen.getByRole("dialog", { name: "Add note" })).toBeInTheDocument();
    expect(api.calls("POST", "/note")).toHaveLength(1);
    api.release("note");
    await dialogGone();
  });

  it("asks before discarding typed text", async () => {
    setup();
    await screen.findByText("No sources yet");
    openNote();
    await screen.findByRole("dialog", { name: "Add note" });
    typeNote("Unsaved thoughts");
    fireEvent.click(within(noteDialog()).getByRole("button", { name: "Cancel" }));
    const confirm = await screen.findByRole("dialog", { name: "Discard this note?" });
    fireEvent.click(within(confirm).getByRole("button", { name: "Keep editing" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Discard this note?" })).toBeNull());
    expect(within(noteDialog()).getByLabelText("Note")).toHaveValue("Unsaved thoughts");
    expect(api.calls("POST")).toHaveLength(0);
  });
});

describe("Upload file", () => {
  it("is a real button, in the Tab order, that opens the native file picker", async () => {
    setup();
    await screen.findByText("No sources yet");
    const button = screen.getByRole("button", { name: "Upload file" });
    expect(button.tagName).toBe("BUTTON");
    expect(button).not.toHaveAttribute("tabindex", "-1");
    expect(button).not.toBeDisabled();
    // The native input is only the picker's mechanism: the button, not a label around a display:none input, is the control.
    expect(fileInput().tabIndex).toBe(-1);
    const openPicker = vi.spyOn(fileInput(), "click");
    fireEvent.click(button);
    expect(openPicker).toHaveBeenCalledTimes(1);
  });

  it("restricts the picker to the supported formats", async () => {
    setup();
    await screen.findByText("No sources yet");
    const accept = (fileInput().getAttribute("accept") ?? "").split(",");
    for (const extension of [".pdf", ".txt", ".docx", ".pptx", ".png", ".jpg", ".jpeg"]) expect(accept).toContain(extension);
  });

  it("uploads a supported file with the existing JSON payload, refreshes the list and clears the input", async () => {
    setup();
    await screen.findByText("No sources yet");
    pick(makeFile("notes.txt", "text/plain", "hello"));
    expect(await screen.findByText("notes.txt")).toBeInTheDocument();
    expect(api.calls("POST", "/upload")).toHaveLength(1);
    expect(api.calls("POST", "/upload")[0].body).toEqual({ fileName: "notes.txt", mimeType: "text/plain", dataBase64: "aGVsbG8=" });
    await waitFor(() => expect(listCalls()).toHaveLength(2));
    expect(fileInput().value).toBe("");
  });

  it("does not reject a supported file whose type the browser left empty", async () => {
    setup();
    await screen.findByText("No sources yet");
    pick(makeFile("plain.txt", "", "hello"));
    await screen.findByText("plain.txt");
    expect(api.calls("POST", "/upload")[0].body).toMatchObject({ fileName: "plain.txt", mimeType: "text/plain" });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("refuses a file over the size limit, a definitively unsupported type and an empty file - without any request", async () => {
    setup();
    await screen.findByText("No sources yet");

    const big = makeFile("huge.pdf", "application/pdf", "x");
    Object.defineProperty(big, "size", { value: MAX_UPLOAD_SIZE_BYTES + 1 });
    pick(big);
    expect(screen.getByRole("alert")).toHaveTextContent(/huge\.pdf.*25 MB/);

    pick(makeFile("clip.mp4", "video/mp4", "x"));
    expect(screen.getByRole("alert")).toHaveTextContent(/isn't a supported file type.*PDF, DOCX, PPTX, TXT, PNG or JPEG/);

    pick(makeFile("empty.txt", "text/plain", ""));
    expect(screen.getByRole("alert")).toHaveTextContent(/empty/);

    expect(api.calls("POST")).toHaveLength(0);
  });

  it("ignores a cancelled picker silently", async () => {
    setup();
    await screen.findByText("No sources yet");
    fireEvent.change(fileInput(), { target: { files: [] } });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(api.calls("POST")).toHaveLength(0);
  });

  it("shows the server's message for a rejected file and lets the same file be chosen again", async () => {
    const config: SourcesApiConfig = { fail: { upload: 400 }, failMessage: "Unsupported or unrecognized file type" };
    setup(config);
    await screen.findByText("No sources yet");
    const file = makeFile("report.pdf", "application/pdf", "%PDF-1.4");
    pick(file);
    expect(await screen.findByRole("alert")).toHaveTextContent("Unsupported or unrecognized file type");

    config.fail = {};
    pick(file);
    expect(await screen.findByText("report.pdf")).toBeInTheDocument();
    expect(api.calls("POST", "/upload")).toHaveLength(2);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("replaces a server failure with a generic message", async () => {
    setup({ fail: { upload: 500 }, failMessage: "ENOSPC internal detail" });
    await screen.findByText("No sources yet");
    pick(makeFile("a.txt", "text/plain"));
    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't upload that file. Check your connection and try again.");
    expect(screen.queryByText(/ENOSPC/)).toBeNull();
  });

  it("shows progress and ignores further selections while an upload is pending", async () => {
    setup({ hold: ["upload"] });
    await screen.findByText("No sources yet");
    pick(makeFile("slow.txt", "text/plain"));
    await waitFor(() => expect(api.calls("POST", "/upload")).toHaveLength(1));

    const busy = screen.getByRole("button", { name: "Uploading..." });
    expect(busy).toHaveAttribute("aria-busy", "true");
    expect(screen.getByText("Uploading slow.txt...")).toBeInTheDocument();
    fireEvent.click(busy);
    pick(makeFile("second.txt", "text/plain"));
    expect(api.calls("POST", "/upload")).toHaveLength(1);

    api.release("upload");
    expect(await screen.findByText("slow.txt")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Upload file" })).not.toHaveAttribute("aria-busy");
    expect(api.calls("POST", "/upload")).toHaveLength(1);
  });
});

describe("Delete source", () => {
  const sources = [sourceFixture({ id: "source-1", title: "Example article" }), sourceFixture({ id: "source-2", title: "Second article" })];
  const askDelete = (name = "Delete Link: Example article") => fireEvent.click(screen.getByRole("button", { name }));
  const confirmDialog = () => screen.getByRole("dialog", { name: "Delete this source?" });

  it("asks for confirmation, names the source and puts focus on Cancel", async () => {
    setup({ sources });
    await screen.findByText("Example article");
    askDelete();
    const dialog = await screen.findByRole("dialog", { name: "Delete this source?" });
    expect(within(dialog).getByText("Link: Example article")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Delete source" })).toBeInTheDocument();
    await waitFor(() => expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveFocus());
    expect(api.calls("DELETE")).toHaveLength(0);
  });

  it("does not delete anything when cancelled or dismissed", async () => {
    setup({ sources });
    await screen.findByText("Example article");
    askDelete();
    await screen.findByRole("dialog", { name: "Delete this source?" });
    fireEvent.click(within(confirmDialog()).getByRole("button", { name: "Cancel" }));
    await dialogGone();

    askDelete();
    await screen.findByRole("dialog", { name: "Delete this source?" });
    escape();
    await dialogGone();

    expect(api.calls("DELETE")).toHaveLength(0);
    expect(screen.getByText("Example article")).toBeInTheDocument();
  });

  it("deletes the chosen source with the existing request, closes, and refreshes the list", async () => {
    setup({ sources });
    await screen.findByText("Example article");
    askDelete("Delete Link: Second article");
    await screen.findByRole("dialog", { name: "Delete this source?" });
    fireEvent.click(within(confirmDialog()).getByRole("button", { name: "Delete source" }));
    await dialogGone();
    expect(api.calls("DELETE")).toHaveLength(1);
    expect(api.calls("DELETE")[0].path).toBe(`/api/courses/${COURSE}/sources/source-2`);
    await waitFor(() => expect(screen.queryByText("Second article")).toBeNull());
    expect(screen.getByText("Example article")).toBeInTheDocument();
    expect(listCalls()).toHaveLength(2);
  });

  it("keeps the confirmation open and the source listed, with a visible error, when deletion fails - and can retry", async () => {
    const config: SourcesApiConfig = { sources, fail: { delete: 500 }, failMessage: "internal detail" };
    setup(config);
    await screen.findByText("Example article");
    askDelete();
    await screen.findByRole("dialog", { name: "Delete this source?" });
    fireEvent.click(within(confirmDialog()).getByRole("button", { name: "Delete source" }));

    expect(await within(confirmDialog()).findByText("Couldn't delete this source. Try again.")).toBeInTheDocument();
    expect(within(confirmDialog()).getByRole("alert")).toBeInTheDocument();
    expect(screen.queryByText(/internal detail/)).toBeNull();
    expect(within(confirmDialog()).getByText("Link: Example article")).toBeInTheDocument();
    expect(screen.getAllByText("Example article").length).toBeGreaterThan(0);
    expect(within(confirmDialog()).getByRole("button", { name: "Delete source" })).not.toBeDisabled();

    config.fail = {};
    fireEvent.click(within(confirmDialog()).getByRole("button", { name: "Delete source" }));
    await dialogGone();
    expect(api.calls("DELETE")).toHaveLength(2);
    await waitFor(() => expect(screen.queryByText("Example article")).toBeNull());
  });

  it("sends one request while pending and cannot be dismissed", async () => {
    setup({ sources, hold: ["delete"] });
    await screen.findByText("Example article");
    askDelete();
    await screen.findByRole("dialog", { name: "Delete this source?" });
    fireEvent.click(within(confirmDialog()).getByRole("button", { name: "Delete source" }));
    await waitFor(() => expect(api.calls("DELETE")).toHaveLength(1));

    const pendingButton = within(confirmDialog()).getByRole("button", { name: "Deleting..." });
    expect(pendingButton).toBeDisabled();
    fireEvent.click(pendingButton);
    expect(within(confirmDialog()).getByRole("button", { name: "Cancel" })).toBeDisabled();
    escape();
    fireEvent.click(screen.getByTestId("dialog-scrim"));
    expect(screen.getByRole("dialog", { name: "Delete this source?" })).toBeInTheDocument();
    expect(api.calls("DELETE")).toHaveLength(1);

    api.release("delete");
    await dialogGone();
    expect(api.calls("DELETE")).toHaveLength(1);
  });
});
