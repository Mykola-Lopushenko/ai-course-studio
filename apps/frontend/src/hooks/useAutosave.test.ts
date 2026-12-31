import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useAutosave } from "./useAutosave";

describe("useAutosave", () => {
  it("debounces onChange, saves once, and reports saved", async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    const { result } = renderHook(() => useAutosave({ id: "field-1", value: "initial", onSave, delayMs: 20 }));

    expect(result.current.status).toBe("idle");

    act(() => {
      result.current.onChange("a");
    });
    act(() => {
      result.current.onChange("ab");
    });
    act(() => {
      result.current.onChange("abc");
    });

    // Still debouncing - no save fired from the intermediate keystrokes.
    expect(result.current.status).toBe("pending");
    expect(onSave).not.toHaveBeenCalled();

    await waitFor(() => expect(result.current.status).toBe("saved"));
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave).toHaveBeenCalledWith("abc");
  });

  it("reports an error status on a failed save, and retry() re-attempts it", async () => {
    const onSave = vi.fn().mockRejectedValueOnce(new Error("network down")).mockResolvedValueOnce(undefined);
    const { result } = renderHook(() => useAutosave({ id: "field-2", value: "", onSave, delayMs: 10 }));

    act(() => {
      result.current.onChange("edited");
    });

    await waitFor(() => expect(result.current.status).toBe("error"));
    expect(result.current.error).toMatch(/network down/);

    act(() => {
      result.current.retry();
    });

    await waitFor(() => expect(result.current.status).toBe("saved"));
    expect(onSave).toHaveBeenCalledTimes(2);
  });

  it("never calls onSave if the value is edited back to the last-saved value before the debounce fires", async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    const { result } = renderHook(() => useAutosave({ id: "field-3", value: "same", onSave, delayMs: 50 }));

    act(() => {
      result.current.onChange("different");
    });
    act(() => {
      result.current.onChange("same");
    });

    expect(result.current.status).toBe("idle");

    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(onSave).not.toHaveBeenCalled();
  });
});
