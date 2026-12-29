import { act, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";

/**
 * The browser entry: mounts into #root with the query client, tooltip
 * provider, router, the app and a toaster that follows the theme.
 */

const { createRoot, toasterProps, seen } = vi.hoisted(() => ({
  createRoot: vi.fn(),
  toasterProps: [] as Array<Record<string, unknown>>,
  seen: { path: "", retry: undefined as unknown, refetchOnWindowFocus: undefined as unknown },
}));

vi.mock("react-dom/client", () => ({ createRoot }));
vi.mock("sonner", () => ({
  Toaster: (props: Record<string, unknown>) => {
    toasterProps.push(props);
    return <div data-testid="toaster" data-theme={String(props.theme)} />;
  },
}));
vi.mock("./App", async () => {
  const { useQueryClient } = await import("@tanstack/react-query");
  const { useLocation } = await import("react-router-dom");
  return {
    default: function App() {
      const qc = useQueryClient();
      const loc = useLocation();
      const q = qc.getDefaultOptions().queries ?? {};
      seen.path = loc.pathname;
      seen.retry = q.retry;
      seen.refetchOnWindowFocus = q.refetchOnWindowFocus;
      return <p>app</p>;
    },
  };
});

afterEach(() => {
  document.body.innerHTML = "";
  localStorage.clear();
});

describe("main entry", () => {
  it("mounts the app into #root inside its providers, with a themed toaster", async () => {
    // Set by the pre-rename build: legacy-storage must move it before the store reads it.
    localStorage.setItem("dsip_theme", "light");
    const rootEl = document.createElement("div");
    rootEl.id = "root";
    document.body.appendChild(rootEl);

    let rendered: ReactNode = null;
    createRoot.mockImplementation((el: HTMLElement) => ({
      render: (node: ReactNode) => {
        rendered = node;
        render(<>{node}</>, { container: el });
      },
    }));

    await act(async () => {
      await import("./main");
    });

    expect(createRoot).toHaveBeenCalledTimes(1);
    expect(createRoot).toHaveBeenCalledWith(rootEl);
    expect(rendered).not.toBeNull();
    expect(rootEl).toHaveTextContent("app");
    expect(seen).toEqual({ path: "/", retry: 1, refetchOnWindowFocus: false });

    expect(localStorage.getItem("monosip_theme")).toBe("light");
    expect(localStorage.getItem("dsip_theme")).toBeNull();
    const toaster = rootEl.querySelector('[data-testid="toaster"]')!;
    expect(toaster).toHaveAttribute("data-theme", "light");
    const last = toasterProps.at(-1)!;
    expect(last.position).toBe("top-right");
    expect(last.toastOptions).toEqual({
      style: {
        background: "var(--popover)",
        color: "var(--popover-foreground)",
        border: "1px solid var(--border)",
        borderRadius: "var(--radius-md)",
      },
    });

    const { useStore } = await import("./store");
    act(() => useStore.getState().setTheme("dark"));
    expect(toaster).toHaveAttribute("data-theme", "dark");
  });
});
