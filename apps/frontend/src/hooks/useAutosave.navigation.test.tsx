import { act, cleanup, fireEvent, renderHook, screen, waitFor } from "@testing-library/react";
import { Link } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderInDataRouter } from "../../tests/dataRouterHelpers";
import { LocationProbe } from "../../tests/shellHelpers";
import { useAutosave } from "./useAutosave";

/** UX-3C.5A.5A (G2): autosave integrity. */

function unloadPrevented() {
  const event = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

function Field({ onSave, delayMs = 30 }: { onSave: (value: string) => Promise<unknown>; delayMs?: number }) {
  const field = useAutosave({ id: "field", value: "", onSave, delayMs });
  return (
    <div>
      <input aria-label="field" value={field.draft} onChange={(event) => field.onChange(event.target.value)} />
      <p data-testid="status">{field.status}</p>
      <Link to="/other">Go other</Link>
      <LocationProbe />
    </div>
  );
}

function renderField(onSave: (value: string) => Promise<unknown>, delayMs?: number) {
  return renderInDataRouter(
    [
      { path: "/edit", element: <Field onSave={onSave} delayMs={delayMs} /> },
      { path: "/other", element: <h1>Other page</h1> },
    ],
    { route: "/edit" },
  );
}

/**
 * A deterministic debounce clock that freezes NOTHING else. Only timers created with the one distinctive debounce delay
 * are captured (and run when the test says so); every other setTimeout/clearTimeout - Testing Library's waitFor and its
 * asyncWrapper drain, React, router, the dialog's animation - goes straight to the real timers. (Faking all timers with
 * vi.useFakeTimers deadlocks Testing Library: its asyncWrapper awaits a real setTimeout(0) after every findBy/waitFor,
 * which a frozen clock never fires, and it only advances jest - not vitest - fake timers.)
 */
const DEBOUNCE_MS = 4321;
let activeClock: { restore: () => void } | null = null;

function installDebounceClock() {
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const captured = new Map<number, () => void>();
  let nextId = -1;
  const setSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
    if (timeout === DEBOUNCE_MS && typeof handler === "function") {
      const id = nextId--;
      captured.set(id, () => (handler as (...a: unknown[]) => void)(...args));
      return id as unknown as ReturnType<typeof setTimeout>;
    }
    return realSetTimeout(handler as () => void, timeout, ...args);
  }) as typeof setTimeout);
  const clearSpy = vi.spyOn(globalThis, "clearTimeout").mockImplementation(((id?: number) => {
    if (typeof id === "number" && captured.delete(id)) return;
    realClearTimeout(id as unknown as ReturnType<typeof setTimeout>);
  }) as typeof clearTimeout);
  const clock = {
    pendingCount: () => captured.size,
    /** Lets the debounce deadline pass: runs every still-pending debounce callback (cancelled ones are gone). */
    expire: async () => {
      const due = [...captured.values()];
      captured.clear();
      await act(async () => {
        for (const run of due) run();
      });
    },
    restore: () => {
      setSpy.mockRestore();
      clearSpy.mockRestore();
      captured.clear();
    },
  };
  activeClock = clock;
  return clock;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

afterEach(() => {
  // Timers are restored even when an assertion failed mid-test.
  activeClock?.restore();
  activeClock = null;
  // Unmount first, then check that nothing is left registered for the next test.
  cleanup();
  expect(unloadPrevented()).toBe(false);
});

describe("useAutosave and navigation", () => {
  it("protects a pending (not yet sent) edit, and Discard and leave cancels it so it is never sent", async () => {
    const clock = installDebounceClock();
    const onSave = vi.fn().mockResolvedValue(undefined);
    renderField(onSave, DEBOUNCE_MS);
    fireEvent.change(screen.getByLabelText("field"), { target: { value: "typed" } });
    expect(screen.getByTestId("status")).toHaveTextContent("pending");
    expect(clock.pendingCount()).toBe(1);

    fireEvent.click(screen.getByRole("link", { name: "Go other" }));
    await screen.findByRole("dialog", { name: "Leave without saving?" });
    // Before the decision: the debounce has not expired (the test decides when it does), so nothing was dispatched.
    expect(onSave).not.toHaveBeenCalled();
    expect(clock.pendingCount()).toBe(1);

    fireEvent.click(screen.getByRole("button", { name: "Discard and leave" }));
    await screen.findByRole("heading", { name: "Other page" });

    // Discard cancelled the debounce itself, so letting the deadline pass dispatches nothing.
    expect(clock.pendingCount()).toBe(0);
    await clock.expire();
    expect(onSave).not.toHaveBeenCalled();
  });

  it("a request already dispatched before Discard is not cancelled: it was sent exactly once and navigation still completes", async () => {
    const clock = installDebounceClock();
    const onSave = vi.fn(() => new Promise<void>(() => {})); // sent, never settles during the test
    renderField(onSave, DEBOUNCE_MS);
    fireEvent.change(screen.getByLabelText("field"), { target: { value: "typed" } });
    fireEvent.click(screen.getByRole("link", { name: "Go other" }));
    await screen.findByRole("dialog", { name: "Leave without saving?" });
    expect(onSave).not.toHaveBeenCalled();

    // The debounce expires while the dialog is open: the request is sent and is now in flight (still unconfirmed).
    await clock.expire();
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave).toHaveBeenCalledWith("typed");
    expect(screen.getByTestId("status")).toHaveTextContent("saving");
    expect(screen.getByRole("dialog", { name: "Leave without saving?" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Discard and leave" }));
    await screen.findByRole("heading", { name: "Other page" });
    await clock.expire();
    // Discard cancelled nothing that was already sent, and sent nothing more.
    expect(onSave).toHaveBeenCalledTimes(1);
  });

  it("Stay keeps the pending edit, which is then still saved by its own debounce", async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    renderField(onSave);
    fireEvent.change(screen.getByLabelText("field"), { target: { value: "typed" } });
    fireEvent.click(screen.getByRole("link", { name: "Go other" }));
    await screen.findByRole("dialog", { name: "Leave without saving?" });
    fireEvent.click(screen.getByRole("button", { name: "Stay" }));

    await waitFor(() => expect(screen.getByTestId("status")).toHaveTextContent("saved"));
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave).toHaveBeenCalledWith("typed");
    expect(screen.getByLabelText("field")).toHaveValue("typed");
  });

  it("keeps a FAILED save protected", async () => {
    const onSave = vi.fn().mockRejectedValue(new Error("network down"));
    renderField(onSave);
    fireEvent.change(screen.getByLabelText("field"), { target: { value: "typed" } });
    await waitFor(() => expect(screen.getByTestId("status")).toHaveTextContent("error"));

    fireEvent.click(screen.getByRole("link", { name: "Go other" }));
    expect(await screen.findByRole("dialog", { name: "Leave without saving?" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Stay" }));
    // Still failed, still unsaved: the beforeunload protection also remains until this test's cleanup below.
    expect(unloadPrevented()).toBe(true);
    fireEvent.click(screen.getByRole("link", { name: "Go other" }));
    fireEvent.click(await screen.findByRole("button", { name: "Discard and leave" }));
    await screen.findByRole("heading", { name: "Other page" });
  });

  it("navigates immediately once the edit has been saved", async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    renderField(onSave);
    fireEvent.change(screen.getByLabelText("field"), { target: { value: "typed" } });
    await waitFor(() => expect(screen.getByTestId("status")).toHaveTextContent("saved"));
    fireEvent.click(screen.getByRole("link", { name: "Go other" }));
    expect(await screen.findByRole("heading", { name: "Other page" })).toBeInTheDocument();
  });
});

describe("useAutosave in-flight saves and navigation", () => {
  function renderHeldField() {
    const settle: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];
    const onSave = vi.fn(
      () =>
        new Promise<void>((resolve, reject) => {
          settle.push({ resolve, reject });
        }),
    );
    renderField(onSave);
    return { onSave, settle };
  }

  it("does not treat a request that is still in flight as persisted: leaving asks first, and the browser warning is armed", async () => {
    const { onSave } = renderHeldField();
    fireEvent.change(screen.getByLabelText("field"), { target: { value: "typed" } });
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId("status")).toHaveTextContent("saving");
    expect(unloadPrevented()).toBe(true);

    fireEvent.click(screen.getByRole("link", { name: "Go other" }));
    expect(await screen.findByRole("dialog", { name: "Leave without saving?" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Stay" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByLabelText("field")).toHaveValue("typed");
  });

  it("when the in-flight request then fails after Stay, the edit is still there, still failed and still protected", async () => {
    const { settle } = renderHeldField();
    fireEvent.change(screen.getByLabelText("field"), { target: { value: "typed" } });
    await waitFor(() => expect(settle).toHaveLength(1));
    fireEvent.click(screen.getByRole("link", { name: "Go other" }));
    fireEvent.click(await screen.findByRole("button", { name: "Stay" }));

    await act(async () => {
      settle[0]!.reject(new Error("network down"));
    });
    await waitFor(() => expect(screen.getByTestId("status")).toHaveTextContent("error"));
    expect(screen.getByLabelText("field")).toHaveValue("typed");

    fireEvent.click(screen.getByRole("link", { name: "Go other" }));
    expect(await screen.findByRole("dialog", { name: "Leave without saving?" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Discard and leave" }));
    await screen.findByRole("heading", { name: "Other page" });
  });

  it("navigates without a dialog once the in-flight request has succeeded", async () => {
    const { settle } = renderHeldField();
    fireEvent.change(screen.getByLabelText("field"), { target: { value: "typed" } });
    await waitFor(() => expect(settle).toHaveLength(1));
    await act(async () => {
      settle[0]!.resolve();
    });
    await waitFor(() => expect(screen.getByTestId("status")).toHaveTextContent("saved"));
    fireEvent.click(screen.getByRole("link", { name: "Go other" }));
    expect(await screen.findByRole("heading", { name: "Other page" })).toBeInTheDocument();
  });

  it("a newer edit made while a save is in flight stays protected and is sent only after the first save settles", async () => {
    const { onSave, settle } = renderHeldField();
    fireEvent.change(screen.getByLabelText("field"), { target: { value: "a" } });
    await waitFor(() => expect(settle).toHaveLength(1));
    fireEvent.change(screen.getByLabelText("field"), { target: { value: "ab" } });
    await act(async () => {
      await sleep(80);
    });
    expect(onSave).toHaveBeenCalledTimes(1);
    await act(async () => {
      settle[0]!.resolve();
    });
    await waitFor(() => expect(settle).toHaveLength(2));
    expect(onSave).toHaveBeenLastCalledWith("ab");
    expect(screen.getByTestId("status")).toHaveTextContent("saving");
    await act(async () => {
      settle[1]!.resolve();
    });
    await waitFor(() => expect(screen.getByTestId("status")).toHaveTextContent("saved"));
  });
});

describe("useAutosave lifecycle", () => {
  it("does not save or report an edit as saved when it unmounts, and leaves no registration behind", async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    const { result, unmount } = renderHook(() => useAutosave({ id: "field-unmount", value: "", onSave, delayMs: 20 }));
    act(() => result.current.onChange("never sent"));
    expect(unloadPrevented()).toBe(true);
    unmount();
    expect(unloadPrevented()).toBe(false);
    await sleep(60);
    expect(onSave).not.toHaveBeenCalled();
  });

  it("an older completion neither clears nor overwrites a newer edit; saves are sent one at a time, in order", async () => {
    const resolvers: Array<() => void> = [];
    const onSave = vi.fn(() => new Promise<void>((resolve) => resolvers.push(resolve)));
    const { result } = renderHook(() => useAutosave({ id: "field-race", value: "", onSave, delayMs: 10 }));

    act(() => result.current.onChange("a"));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(result.current.status).toBe("saving");

    // A newer edit while the first save is in flight, and its debounce fires before the first save settles.
    act(() => result.current.onChange("ab"));
    await act(async () => {
      await sleep(40);
    });
    expect(onSave).toHaveBeenCalledTimes(1); // not sent concurrently

    await act(async () => {
      resolvers[0]!();
    });
    // The older completion did not mark the newer edit saved.
    expect(result.current.status).not.toBe("saved");
    expect(unloadPrevented()).toBe(true);

    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(2));
    expect(onSave).toHaveBeenLastCalledWith("ab");
    await act(async () => {
      resolvers[1]!();
    });
    await waitFor(() => expect(result.current.status).toBe("saved"));
    expect(unloadPrevented()).toBe(false);
  });

  it("does not leave a registration after a failed save is retried successfully", async () => {
    const onSave = vi.fn().mockRejectedValueOnce(new Error("down")).mockResolvedValueOnce(undefined);
    const { result } = renderHook(() => useAutosave({ id: "field-retry", value: "", onSave, delayMs: 10 }));
    act(() => result.current.onChange("x"));
    await waitFor(() => expect(result.current.status).toBe("error"));
    expect(unloadPrevented()).toBe(true);
    act(() => result.current.retry());
    await waitFor(() => expect(result.current.status).toBe("saved"));
    expect(unloadPrevented()).toBe(false);
  });
});