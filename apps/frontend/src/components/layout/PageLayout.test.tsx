import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { PageContainer } from "./PageContainer";
import { PageHeader } from "./PageHeader";

describe("PageContainer", () => {
  it("defaults to a centred 1280px content width", () => {
    render(<PageContainer data-testid="c">content</PageContainer>);
    const el = screen.getByTestId("c");
    expect(el.className).toContain("mx-auto");
    expect(el.className).toContain("w-full");
    expect(el.className).toContain("max-w-[1280px]");
  });

  it("offers a narrow (768px) and a wide (existing 1440px cap) variant", () => {
    render(
      <>
        <PageContainer variant="narrow" data-testid="n" />
        <PageContainer variant="wide" data-testid="w" />
      </>,
    );
    expect(screen.getByTestId("n").className).toContain("max-w-3xl");
    expect(screen.getByTestId("w").className).toContain("max-w-content");
  });

  it("adds no horizontal padding of its own (the shell applies the gutter token)", () => {
    render(<PageContainer data-testid="c" />);
    expect(screen.getByTestId("c").className).not.toMatch(/\bp[xlr]?-\d/);
  });

  it("merges a consumer className and passes native attributes through", () => {
    render(
      <PageContainer className="py-8" aria-label="Page body" data-testid="c">
        x
      </PageContainer>,
    );
    const el = screen.getByTestId("c");
    expect(el.className).toContain("py-8");
    expect(el).toHaveAttribute("aria-label", "Page body");
  });
});

describe("PageHeader", () => {
  it("renders the page's single h1 at 28px, 32px on large screens", () => {
    render(<PageHeader title="Billing" />);
    const heading = screen.getByRole("heading", { level: 1, name: "Billing" });
    expect(heading.className).toContain("text-[28px]");
    expect(heading.className).toContain("lg:text-[32px]");
    expect(screen.getAllByRole("heading")).toHaveLength(1);
  });

  it("renders an optional description at 15px, 16px from sm", () => {
    render(<PageHeader title="Billing" description="Manage credits." />);
    const description = screen.getByText("Manage credits.");
    expect(description.className).toContain("text-[15px]");
    expect(description.className).toContain("sm:text-base");
  });

  it("omits the description and actions when not given", () => {
    const { container } = render(<PageHeader title="Billing" />);
    expect(container.querySelector("p")).toBeNull();
    expect(container.querySelectorAll("button, a")).toHaveLength(0);
  });

  it("places actions beside the title on wider screens and wraps them below on narrow ones", () => {
    const { container } = render(
      <PageHeader title="Library" actions={<button type="button">New</button>} />,
    );
    const root = container.firstElementChild as HTMLElement;
    expect(root.className).toContain("flex-col");
    expect(root.className).toContain("sm:flex-row");
    expect(within(root).getByRole("button", { name: "New" })).toBeInTheDocument();
    expect(within(root).getByRole("button", { name: "New" }).parentElement?.className).toContain("flex-wrap");
  });
});
