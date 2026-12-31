import { render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HealthStatus } from "./HealthStatus";

function renderWithQueryClient(ui: React.ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

describe("HealthStatus", () => {
  beforeEach(() => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          status: "ok",
          service: "ai-agent-course-builder-backend",
          timestamp: new Date().toISOString(),
          database: "connected",
        }),
      }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("shows the backend + database status once the health check resolves", async () => {
    renderWithQueryClient(<HealthStatus />);

    expect(screen.getByText(/checking backend/i)).toBeInTheDocument();

    await waitFor(() => {
      expect(screen.getByText(/backend ok - database connected/i)).toBeInTheDocument();
    });
  });

  it("shows an unreachable state when the request fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: false,
        status: 500,
        json: async () => ({ error: { message: "boom" } }),
      }),
    );

    renderWithQueryClient(<HealthStatus />);

    await waitFor(() => {
      expect(screen.getByText(/backend unreachable/i)).toBeInTheDocument();
    });
  });
});
