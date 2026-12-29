import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";

/**
 * Shared render + interaction helpers for the admin page flow tests
 * (Prompts, MOH, Recordings, CDR, Reports). Module mocks stay in each test
 * file because vi.mock is hoisted per file.
 */
export function renderPage(ui: React.ReactElement, initialEntries: string[] = ["/"]) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  return {
    client,
    ...render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={initialEntries}>{ui}</MemoryRouter>
      </QueryClientProvider>,
    ),
  };
}

/** Open a Radix select and pick an option by its visible label. */
export async function chooseOption(combobox: HTMLElement, name: string) {
  await userEvent.click(combobox);
  await userEvent.click(await screen.findByRole("option", { name }));
}

/** A deferred promise so a test can hold a request open, then settle it. */
export function deferred<T = unknown>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Last GET path the mocked api received that starts with `prefix`. */
export function lastGet(mock: { mock: { calls: unknown[][] } }, prefix: string): string | undefined {
  const calls = mock.mock.calls.map((c) => String(c[0])).filter((p) => p.startsWith(prefix));
  return calls[calls.length - 1];
}
