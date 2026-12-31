import { useEffect, useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Link, MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LocationProbe } from "../../tests/shellHelpers";
import { renderInDataRouter } from "../../tests/dataRouterHelpers";
import { useUnsavedChangesGuard } from "./navigationGuard";

function Editor({ name, dirty, onDiscard }: { name: string; dirty: boolean; onDiscard?: () => void }) {
  const guard = useUnsavedChangesGuard(dirty, onDiscard);
  return <button onClick={guard.release}>{`Release ${name}`}</button>;
}

function EditPage({ editors }: { editors: Array<{ name: string; dirty: boolean; onDiscard?: () => void }> }) {
  return (
    <div>
      <h1>Edit page</h1>
      <Link to="/other">Go other</Link>
      {editors.map((editor) => (
        <Editor key={editor.name} {...editor} />
      ))}
      <LocationProbe />
    </div>
  );
}

function renderEdit(editors: Array<{ name: string; dirty: boolean; onDiscard?: () => void }>, mounts?: string[]) {
  function Other() {
    useEffect(() => {
      mounts?.push("other");
    }, []);
    return <h1>Other page</h1>;
  }
  return renderInDataRouter(
    [
      { path: "/edit", element: <EditPage editors={editors} /> },
      { path: "/other", element: <Other /> },
    ],
    { route: "/edit" },
  );
}

function unloadPrevented() {
  const event = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

afterEach(() => {
  cleanup();
  // No dirty editor may leave the browser warning armed behind it.
  expect(unloadPrevented()).toBe(false);
});

const dialog = () => screen.queryByRole("dialog", { name: "Leave without saving?" });

describe("navigation guard", () => {
  it("lets clean pages navigate freely", async () => {
    renderEdit([{ name: "a", dirty: false }]);
    fireEvent.click(screen.getByRole("link", { name: "Go other" }));
    expect(await screen.findByRole("heading", { name: "Other page" })).toBeInTheDocument();
    expect(dialog()).toBeNull();
  });

  it("asks before leaving with unsaved work, and Stay keeps the page and the draft state", async () => {
    const onDiscard = vi.fn();
    renderEdit([{ name: "a", dirty: true, onDiscard }]);
    fireEvent.click(screen.getByRole("link", { name: "Go other" }));
    expect(await screen.findByRole("dialog", { name: "Leave without saving?" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Edit page" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Stay" }));
    // The dialog leaves with an exit animation, so it is removed asynchronously.
    await waitFor(() => expect(dialog()).toBeNull());
    expect(screen.getByTestId("location")).toHaveTextContent("/edit");
    expect(onDiscard).not.toHaveBeenCalled();
  });

  it("Discard and leave discards the dirty editors and proceeds exactly once", async () => {
    const mounts: string[] = [];
    const dirtyDiscard = vi.fn();
    const cleanDiscard = vi.fn();
    renderEdit(
      [
        { name: "dirty", dirty: true, onDiscard: dirtyDiscard },
        { name: "clean", dirty: false, onDiscard: cleanDiscard },
      ],
      mounts,
    );
    fireEvent.click(screen.getByRole("link", { name: "Go other" }));
    await screen.findByRole("dialog", { name: "Leave without saving?" });
    fireEvent.click(screen.getByRole("button", { name: "Discard and leave" }));

    expect(await screen.findByRole("heading", { name: "Other page" })).toBeInTheDocument();
    await waitFor(() => expect(dialog()).toBeNull());
    expect(dirtyDiscard).toHaveBeenCalledTimes(1);
    expect(cleanDiscard).not.toHaveBeenCalled();
    expect(mounts).toEqual(["other"]);
  });

  it("serves several dirty editors with one dialog, and repeated attempts do not stack dialogs", async () => {
    renderEdit([
      { name: "one", dirty: true },
      { name: "two", dirty: true },
    ]);
    const link = screen.getByRole("link", { name: "Go other" });
    fireEvent.click(link);
    await screen.findByRole("dialog", { name: "Leave without saving?" });
    fireEvent.click(link);
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
  });

  it("does not block a change that keeps the page (search or hash only)", async () => {
    const { router } = renderEdit([{ name: "a", dirty: true }]);
    await act(async () => {
      await router.navigate("/edit?tab=2#top");
    });
    expect(dialog()).toBeNull();
    expect(screen.getByTestId("location")).toHaveTextContent("/edit?tab=2");
  });

  it("holds browser Back while dirty and lets Stay cancel it", async () => {
    const { router } = renderInDataRouter(
      [
        { path: "/edit", element: <EditPage editors={[{ name: "a", dirty: true }]} /> },
        { path: "/other", element: <h1>Other page</h1> },
      ],
      { entries: ["/other", "/edit"], index: 1 },
    );
    await act(async () => {
      await router.navigate(-1);
    });
    expect(await screen.findByRole("dialog", { name: "Leave without saving?" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Stay" }));
    await act(async () => {});
    expect(screen.getByTestId("location")).toHaveTextContent("/edit");
  });

  it("holds programmatic navigation too", async () => {
    const { router } = renderEdit([{ name: "a", dirty: true }]);
    await act(async () => {
      void router.navigate("/other");
    });
    expect(await screen.findByRole("dialog", { name: "Leave without saving?" })).toBeInTheDocument();
  });

  it("an editor that released itself after a successful save no longer blocks, and others stay protected", async () => {
    renderEdit([
      { name: "saved", dirty: true },
      { name: "other", dirty: true },
    ]);
    fireEvent.click(screen.getByRole("button", { name: "Release saved" }));
    fireEvent.click(screen.getByRole("link", { name: "Go other" }));
    // `other` is still dirty: releasing one editor is not a global bypass.
    expect(await screen.findByRole("dialog", { name: "Leave without saving?" })).toBeInTheDocument();
  });

  it("a released sole editor navigates without a dialog", async () => {
    renderEdit([{ name: "saved", dirty: true }]);
    fireEvent.click(screen.getByRole("button", { name: "Release saved" }));
    fireEvent.click(screen.getByRole("link", { name: "Go other" }));
    expect(await screen.findByRole("heading", { name: "Other page" })).toBeInTheDocument();
    expect(dialog()).toBeNull();
  });

  it("registers nothing (and never throws) outside the guard root", () => {
    render(
      <MemoryRouter initialEntries={["/edit"]}>
        <Routes>
          <Route path="/edit" element={<Editor name="a" dirty />} />
        </Routes>
      </MemoryRouter>,
    );
    expect(screen.getByRole("button", { name: "Release a" })).toBeInTheDocument();
  });

  it("keeps an editor mounted, with its state, across a search/hash-only change, and still blocks leaving the page afterwards", async () => {
    function StatefulEditor() {
      const [text, setText] = useState("");
      useUnsavedChangesGuard(text !== "");
      return <input aria-label="draft" value={text} onChange={(event) => setText(event.target.value)} />;
    }
    const { router } = renderInDataRouter(
      [
        {
          path: "/edit",
          element: (
            <>
              <StatefulEditor />
              <Link to="/other">Go other</Link>
            </>
          ),
        },
        { path: "/other", element: <h1>Other page</h1> },
      ],
      { route: "/edit" },
    );
    fireEvent.change(screen.getByLabelText("draft"), { target: { value: "unsaved" } });
    await act(async () => {
      await router.navigate("/edit?module=2#section");
    });
    expect(dialog()).toBeNull();
    expect(screen.getByLabelText("draft")).toHaveValue("unsaved");

    fireEvent.click(screen.getByRole("link", { name: "Go other" }));
    expect(await screen.findByRole("dialog", { name: "Leave without saving?" })).toBeInTheDocument();
  });
});

describe("browser unload warning", () => {
  it("is armed only while an editor is dirty, with or without the in-app guard", () => {
    const { rerender } = render(
      <MemoryRouter>
        <Editor name="a" dirty={false} />
      </MemoryRouter>,
    );
    expect(unloadPrevented()).toBe(false);
    rerender(
      <MemoryRouter>
        <Editor name="a" dirty />
      </MemoryRouter>,
    );
    expect(unloadPrevented()).toBe(true);
    rerender(
      <MemoryRouter>
        <Editor name="a" dirty={false} />
      </MemoryRouter>,
    );
    expect(unloadPrevented()).toBe(false);
  });

  it("is disarmed when the dirty editor unmounts", () => {
    const { unmount } = render(
      <MemoryRouter>
        <Editor name="a" dirty />
      </MemoryRouter>,
    );
    expect(unloadPrevented()).toBe(true);
    unmount();
    expect(unloadPrevented()).toBe(false);
  });

  it("is disarmed for an editor that released itself after a successful save, but not for another dirty editor", () => {
    render(
      <MemoryRouter>
        <Editor name="saved" dirty />
        <Editor name="other" dirty />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Release saved" }));
    expect(unloadPrevented()).toBe(true);
    cleanup();
    render(
      <MemoryRouter>
        <Editor name="saved" dirty />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Release saved" }));
    expect(unloadPrevented()).toBe(false);
  });

  it("is disarmed after an explicit discard", async () => {
    renderEdit([{ name: "a", dirty: true }]);
    expect(unloadPrevented()).toBe(true);
    fireEvent.click(screen.getByRole("link", { name: "Go other" }));
    fireEvent.click(await screen.findByRole("button", { name: "Discard and leave" }));
    await screen.findByRole("heading", { name: "Other page" });
    expect(unloadPrevented()).toBe(false);
  });
});
