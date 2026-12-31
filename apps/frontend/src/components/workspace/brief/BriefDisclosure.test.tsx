import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { BriefDisclosure } from "./BriefDisclosure";

describe("BriefDisclosure", () => {
  it("is a native button wired to its panel, collapsed by default, with the summary shown only while collapsed", () => {
    render(
      <BriefDisclosure title="Audience" summary="Short summary">
        <input aria-label="draft" />
      </BriefDisclosure>,
    );
    const button = screen.getByRole("button", { name: /^Audience/ });
    expect(button.tagName).toBe("BUTTON");
    expect(button).toHaveAttribute("type", "button");
    expect(button).toHaveAttribute("aria-expanded", "false");
    const panel = document.getElementById(button.getAttribute("aria-controls") ?? "");
    expect(panel).toHaveAttribute("hidden");
    expect(panel).toHaveAttribute("aria-labelledby", button.id);
    expect(screen.getByText("Short summary")).toBeInTheDocument();

    fireEvent.click(button);
    expect(button).toHaveAttribute("aria-expanded", "true");
    expect(panel).not.toHaveAttribute("hidden");
    expect(screen.queryByText("Short summary")).not.toBeInTheDocument();
  });

  it("keeps its content mounted while collapsed so drafts survive", () => {
    render(
      <BriefDisclosure title="Draft" defaultOpen>
        <input aria-label="draft" />
      </BriefDisclosure>,
    );
    const input = screen.getByLabelText("draft") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "keep me" } });
    fireEvent.click(screen.getByRole("button", { name: /draft/i }));
    expect(input.isConnected).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: /draft/i }));
    expect((screen.getByLabelText("draft") as HTMLInputElement).value).toBe("keep me");
  });

  it("renders the title inside a heading and does not nest interactive elements in the button", () => {
    render(<BriefDisclosure title="Heading" headingLevel={2}>body</BriefDisclosure>);
    const heading = screen.getByRole("heading", { level: 2, name: /heading/i });
    const button = screen.getByRole("button", { name: /heading/i });
    expect(heading).toContainElement(button);
    expect(button.querySelector("a, button, input, textarea, select")).toBeNull();
  });
});
