import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";

/**
 * Shared render + Radix Select helpers for the admin page flow tests
 * (Extensions, Dashboard, Blacklist, Settings, Schedules, Integrations).
 * Each test file still declares its own `vi.mock` boundaries.
 */
export function renderPage(ui: React.ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const view = render(
    <QueryClientProvider client={client}>
      <MemoryRouter>{ui}</MemoryRouter>
    </QueryClientProvider>,
  );
  return { ...view, client };
}

export const ue = () => userEvent.setup({ delay: null });

/** Opens a Radix Select trigger and clicks the option with the given label. */
export async function pickOption(trigger: HTMLElement, option: string) {
  const user = ue();
  await user.click(trigger);
  const listbox = await screen.findByRole("listbox");
  await user.click(within(listbox).getByRole("option", { name: option }));
}

/** A controllable promise, for asserting pending states. */
export function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
