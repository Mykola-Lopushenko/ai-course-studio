import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Link, Route, useSearchParams } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Dialog } from "@/components/ui/dialog";
import { renderShell, settleShell, stubApi } from "../../../tests/shellHelpers";
import { focusRouteTarget } from "./useRouteFocus";

const manualNodes: HTMLElement[] = [];

afterEach(() => {
  vi.unstubAllGlobals();
  manualNodes.splice(0).forEach((node) => node.remove());
});

const sidebarLink = (href: string) =>
  screen.getByRole("navigation", { name: "Workspace" }).querySelector<HTMLAnchorElement>(`a[href="${href}"]`)!;

describe("route-change focus management", () => {
  it("does not move focus on the initial page load", async () => {
    stubApi();
    renderShell("/app");
    await settleShell();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
    });
    expect(screen.getByRole("heading", { level: 1, name: "Dashboard page" })).not.toHaveFocus();
    expect(screen.getByRole("main")).not.toHaveFocus();
  });

  it("moves focus to the page heading after a pathname navigation", async () => {
    stubApi();
    renderShell("/app");
    await settleShell();
    fireEvent.click(sidebarLink("/app/billing"));
    const heading = await screen.findByRole("heading", { level: 1, name: "Billing page" });
    await waitFor(() => expect(heading).toHaveFocus());
  });

  it("focuses the Not found heading after navigating to an unknown authenticated path", async () => {
    stubApi();
    function ProbePage() {
      return (
        <div>
          <h1>Probe page</h1>
          <Link to="/app/missing">Go somewhere missing</Link>
        </div>
      );
    }
    renderShell("/app/probe", { extraRoutes: <Route path="/app/probe" element={<ProbePage />} /> });
    await settleShell();
    fireEvent.click(screen.getByRole("link", { name: "Go somewhere missing" }));
    const heading = await screen.findByRole("heading", { level: 1, name: "Page not found" });
    await waitFor(() => expect(heading).toHaveFocus());
  });

  it("does not move focus when only the query string changes", async () => {
    stubApi();
    function FilterPage() {
      const [params, setParams] = useSearchParams();
      return (
        <div>
          <h1>Filter page</h1>
          <p data-testid="status">{params.get("status") ?? "all"}</p>
          <button type="button" onClick={() => setParams({ status: "draft" })}>
            Filter drafts
          </button>
        </div>
      );
    }
    renderShell("/app/filter", { extraRoutes: <Route path="/app/filter" element={<FilterPage />} /> });
    await settleShell();
    const button = screen.getByRole("button", { name: "Filter drafts" });
    button.focus();
    fireEvent.click(button);
    expect(screen.getByTestId("status")).toHaveTextContent("draft");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
    });
    expect(button).toHaveFocus();
  });

  it("does not repeat focus management for a navigation to the same pathname", async () => {
    stubApi();
    renderShell("/app/courses");
    await settleShell();
    const heading = screen.getByRole("heading", { level: 1, name: "Courses page" });
    fireEvent.click(sidebarLink("/app/courses"));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
    });
    expect(heading).not.toHaveFocus();
  });
});

describe("focusRouteTarget", () => {
  function mountMain(markup: string) {
    const wrapper = document.createElement("div");
    wrapper.innerHTML = `<main tabindex="-1">${markup}</main>`;
    document.body.appendChild(wrapper);
    manualNodes.push(wrapper);
    return wrapper.querySelector("main")!;
  }

  it("focuses the h1 inside main and restores its tabindex on blur", () => {
    const main = mountMain("<h1>Title</h1><p>Body</p>");
    const h1 = main.querySelector("h1")!;
    expect(focusRouteTarget(main)).toBe(true);
    expect(h1).toHaveFocus();
    expect(h1).toHaveAttribute("tabindex", "-1");
    h1.blur();
    expect(h1).not.toHaveAttribute("tabindex");
  });

  it("falls back to main when the page has no heading yet", () => {
    const main = mountMain("<p>Loading…</p>");
    expect(focusRouteTarget(main)).toBe(true);
    expect(main).toHaveFocus();
  });

  it("does not take focus from a field the user is editing", () => {
    const main = mountMain('<h1>Title</h1><input aria-label="Script title" />');
    const input = main.querySelector("input")!;
    input.focus();
    expect(focusRouteTarget(main)).toBe(false);
    expect(input).toHaveFocus();
  });

  it("does not take focus from a contenteditable editor", () => {
    const main = mountMain('<h1>Title</h1><div contenteditable="true" tabindex="0" id="editor">text</div>');
    const editor = main.querySelector<HTMLElement>("#editor")!;
    // jsdom does not implement isContentEditable; emulate what browsers report.
    Object.defineProperty(editor, "isContentEditable", { value: true });
    editor.focus();
    expect(focusRouteTarget(main)).toBe(false);
    expect(editor).toHaveFocus();
  });

  it("does not steal focus from an open modal", () => {
    const outer = document.createElement("div");
    outer.innerHTML = '<main tabindex="-1"><h1>Title</h1></main>';
    document.body.appendChild(outer);
    manualNodes.push(outer);
    render(
      <Dialog open onOpenChange={() => undefined} label="Modal">
        <button type="button">Inside modal</button>
      </Dialog>,
    );
    const main = outer.querySelector("main")!;
    expect(focusRouteTarget(main)).toBe(false);
    expect(screen.getByRole("button", { name: "Inside modal" })).toHaveFocus();
  });

  it("returns false for a missing or detached main", () => {
    expect(focusRouteTarget(null)).toBe(false);
    expect(focusRouteTarget(document.createElement("main"))).toBe(false);
  });
});
