import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";

const get = vi.fn();
vi.mock("../../lib/api", () => ({
  api: { get: (...a: unknown[]) => get(...a), post: vi.fn(async () => ({})) },
}));
// The shared load-error block imports the real i18n module, which needs the real initReactI18next.
vi.mock("react-i18next", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-i18next")>();
  return { ...actual, useTranslation: () => ({ t: (k: string) => k }) };
});

import { MyCallsPage } from "./MyCallsPage";

describe("MyCallsPage missed tab", () => {
  it("still lists missed history when the pending-missed request fails", async () => {
    get.mockImplementation(async (path: string) => {
      if (path === "/api/v1/me") return { number: "101" };
      if (path === "/api/v1/me/missed-calls") throw new Error("down");
      return [
        { id: "1", startedAt: "2026-01-01T10:00:00Z", direction: "inbound", caller: "555", callee: "101", disposition: "NO ANSWER" },
        { id: "2", startedAt: "2026-01-01T11:00:00Z", direction: "inbound", caller: "556", callee: "101", disposition: "ANSWERED" },
      ];
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <MyCallsPage />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    await waitFor(() => expect(get).toHaveBeenCalledWith("/api/v1/me/missed-calls"));
    await waitFor(() => expect(client.getQueryState(["my-missed"])?.status).toBe("error"));
    await userEvent.click(screen.getByRole("button", { name: "portal.callsMissed" }));
    expect(screen.queryByText("portal.callsPendingMissed")).toBeNull();
    expect(await screen.findByText(/555/)).toBeInTheDocument();
    expect(screen.queryByText(/556/)).toBeNull();
  });
});
