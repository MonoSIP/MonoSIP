// @vitest-environment-options {"url": "https://pbx.example:8443/portal"}
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("sonner", () => ({ toast: { message: vi.fn() } }));
vi.mock("../lib/api", () => ({ api: { get: vi.fn(async () => null) } }));
// A two-part version (as a hand-built dev bundle may carry) must still yield x.y.z.
const ver = vi.hoisted(() => ({ value: "2.1" }));
vi.mock("../lib/version", () => ({
  get APP_VERSION() {
    return ver.value;
  },
}));

import { useStore } from "../store";
import { usePortalLive } from "./usePortalLive";
import { useUpdateCheck } from "./useUpdateCheck";
import { api } from "../lib/api";

afterEach(() => {
  ver.value = "2.1";
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  useStore.setState({ actor: null });
});

describe("usePortalLive over HTTPS", () => {
  it("opens a secure socket on the page's host", () => {
    const urls: string[] = [];
    vi.stubGlobal(
      "WebSocket",
      class {
        onmessage: unknown;
        onclose: unknown;
        constructor(url: string) {
          urls.push(url);
        }
        close() {}
      },
    );
    useStore.setState({ actor: { type: "extension", id: "e", number: "101", name: "Ali" } as never });
    const client = new QueryClient();
    const { unmount } = renderHook(() => usePortalLive(), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    });
    expect(urls).toEqual(["wss://pbx.example:8443/ws"]);
    unmount();
  });
});

describe("useUpdateCheck preview", () => {
  it("pads a short version to three parts and bumps the patch", async () => {
    vi.stubEnv("VITE_UPDATE_PREVIEW", "1");
    useStore.setState({ actor: { type: "admin", id: "a", email: "a@x" } as never });
    const { result } = renderHook(() => useUpdateCheck());
    await waitFor(() => expect(result.current.status).not.toBeNull());
    expect(result.current.status).toMatchObject({
      current: "2.1",
      latest: "2.1.1",
      updateAvailable: true,
      releaseUrl: "https://github.com/MonoSIP/MonoSIP/releases/tag/v2.1.1",
      name: "v2.1.1",
    });
    expect(api.get).not.toHaveBeenCalled();
  });

  it("reads a non-numeric part as 0, whatever the shipped version is", async () => {
    ver.value = "3.x.0-dev";
    vi.stubEnv("VITE_UPDATE_PREVIEW", "1");
    useStore.setState({ actor: { type: "admin", id: "a", email: "a@x" } as never });
    const { result } = renderHook(() => useUpdateCheck());
    await waitFor(() => expect(result.current.status).not.toBeNull());
    expect(result.current.status).toMatchObject({ current: "3.x.0-dev", latest: "3.0.1" });
  });
});
