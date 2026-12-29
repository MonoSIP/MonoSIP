import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const apiGet = vi.fn();
const apiPost = vi.fn();
const toastSuccess = vi.fn();
const toastError = vi.fn();
vi.mock("../../../lib/api", () => ({
  api: {
    get: (...a: unknown[]) => apiGet(...a),
    post: (...a: unknown[]) => apiPost(...a),
  },
}));
vi.mock("sonner", () => ({
  toast: {
    success: (...a: unknown[]) => toastSuccess(...a),
    error: (...a: unknown[]) => toastError(...a),
  },
}));

import { ApiNodeSettings } from "./ApiNodeSettings";
import type { FlowNodeData } from "./FlowNodes";

function setup(initial: Partial<FlowNodeData>) {
  const state = { data: { flowType: "api", ...initial } as FlowNodeData };
  function Harness() {
    const [data, setData] = useState<FlowNodeData>(state.data);
    return (
      <ApiNodeSettings
        data={data}
        patch={(p) => {
          state.data = { ...state.data, ...p };
          setData((d) => ({ ...d, ...p }));
        }}
        prompts={[{ id: "p1", name: "Please hold" }]}
        mohClasses={[{ id: "m1", name: "jazz" }]}
      />
    );
  }
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  render(
    <QueryClientProvider client={client}>
      <Harness />
    </QueryClientProvider>,
  );
  return state;
}

function field(title: string): HTMLElement {
  const label = screen.getAllByText(title).map((el) => el.closest("label")).find(Boolean);
  if (!label) throw new Error(`no field ${title}`);
  return label as HTMLElement;
}

function input(title: string): HTMLInputElement {
  return field(title).querySelector("input, textarea") as HTMLInputElement;
}

function radio(name: string): HTMLElement {
  const el = screen.getAllByRole("radio").find((r) => r.textContent?.startsWith(name));
  if (!el) throw new Error(`no radio ${name}`);
  return el;
}

async function choose(title: string, option: string) {
  await userEvent.click(within(field(title)).getByRole("combobox"));
  await userEvent.click(await screen.findByRole("option", { name: option }));
}

const headerNames = () => screen.getAllByPlaceholderText("Name") as HTMLInputElement[];
const headerValues = () =>
  screen.getAllByPlaceholderText("Value").filter((el) => el.getAttribute("type") !== "password") as HTMLInputElement[];
const mappingPaths = () => screen.getAllByPlaceholderText("$.data.agent") as HTMLInputElement[];
const mappingVars = () => screen.getAllByPlaceholderText("agent") as HTMLInputElement[];

beforeEach(() => {
  vi.clearAllMocks();
  apiGet.mockResolvedValue([{ id: "sec1", name: "CRM token" }]);
});

describe("request section", () => {
  it("switches method and shows the body only for verbs that send one", async () => {
    const state = setup({ method: "get", url: "" });
    expect(radio("GET")).toHaveAttribute("data-state", "on");
    expect(screen.queryByText("Body")).toBeNull();
    expect(screen.getByRole("button", { name: "Send GET request" })).toBeInTheDocument();

    await userEvent.click(radio("POST"));
    expect(state.data.method).toBe("POST");
    fireEvent.change(input("Body"), { target: { value: '{"a":1}' } });
    expect(state.data.body).toBe('{"a":1}');
    await userEvent.click(radio("DELETE"));
    expect(screen.queryByText("Body")).toBeNull();
  });

  it("edits URL, clamps timeout and toggles one retry", async () => {
    const state = setup({});
    expect(radio("GET")).toHaveAttribute("data-state", "on");
    fireEvent.change(input("URL"), { target: { value: "https://crm/x?p=$caller" } });
    expect(state.data.url).toBe("https://crm/x?p=$caller");
    expect(input("Timeout (ms)").value).toBe("3000");
    fireEvent.change(input("Timeout (ms)"), { target: { value: "1" } });
    expect(state.data.timeoutMs).toBe(500);
    fireEvent.change(input("Timeout (ms)"), { target: { value: "50000" } });
    expect(state.data.timeoutMs).toBe(10000);
    fireEvent.change(input("Timeout (ms)"), { target: { value: "" } });
    expect(state.data.timeoutMs).toBe(3000);

    const retry = screen.getByRole("checkbox");
    expect(retry).toHaveAttribute("aria-checked", "false");
    await userEvent.click(retry);
    expect(state.data.retry).toBe(1);
    await userEvent.click(retry);
    expect(state.data.retry).toBe(0);
  });
});

describe("auth", () => {
  it("picks a secret for bearer auth and a header name for custom auth", async () => {
    const state = setup({ authType: "none" });
    expect(screen.queryByText("Secret")).toBeNull();
    await choose("Auth type", "Bearer token");
    expect(state.data.authType).toBe("bearer");
    await choose("Secret", "CRM token");
    expect(state.data.secretId).toBe("sec1");
    expect(screen.queryByText("Header name")).toBeNull();

    await choose("Auth type", "Custom header + secret");
    expect(input("Header name").value).toBe("X-Api-Key");
    fireEvent.change(input("Header name"), { target: { value: "X-Token" } });
    expect(state.data.authHeader).toBe("X-Token");

    await choose("Auth type", "Basic (secret = base64 user:pass)");
    expect(screen.getByText("Secret")).toBeInTheDocument();
  });

  it("creates a new secret and selects it", async () => {
    apiPost.mockResolvedValue({ id: "sec2" });
    const state = setup({ authType: "bearer" });
    const add = screen.getByRole("button", { name: "Add" });
    // Both name and value are required.
    await userEvent.click(add);
    expect(apiPost).not.toHaveBeenCalled();
    await userEvent.type(screen.getByPlaceholderText("New secret name"), "ERP");
    await userEvent.click(add);
    expect(apiPost).not.toHaveBeenCalled();
    const secretValue = screen.getAllByPlaceholderText("Value").find((el) => el.getAttribute("type") === "password")!;
    await userEvent.type(secretValue, "s3cret");
    await userEvent.click(add);
    await waitFor(() =>
      expect(apiPost).toHaveBeenCalledWith("/api/v1/admin/secrets", { name: "ERP", value: "s3cret" }),
    );
    await waitFor(() => expect(state.data.secretId).toBe("sec2"));
    expect(toastSuccess).toHaveBeenCalledWith("Secret saved");
    expect(screen.getByPlaceholderText("New secret name")).toHaveValue("");
    expect(secretValue).toHaveValue("");
    // The list is refetched so the new secret shows up.
    await waitFor(() => expect(apiGet.mock.calls.filter(([p]) => p === "/api/v1/admin/secrets").length).toBe(2));
  });

  it("reports a failed secret save", async () => {
    apiPost.mockRejectedValue(new Error("duplicate name"));
    setup({ authType: "header" });
    await userEvent.type(screen.getByPlaceholderText("New secret name"), "ERP");
    const secretValue = screen.getAllByPlaceholderText("Value").find((el) => el.getAttribute("type") === "password")!;
    await userEvent.type(secretValue, "x");
    await userEvent.click(screen.getByRole("button", { name: "Add" }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("duplicate name"));
  });

  it("copes with the secrets list still loading", () => {
    apiGet.mockReturnValue(new Promise(() => {}));
    setup({ authType: "bearer", secretId: "gone" });
    expect(within(field("Secret")).getByRole("combobox")).toBeInTheDocument();
  });
});

describe("extra headers", () => {
  it("reads headers stored as an object or a JSON string", () => {
    setup({ headers: { "X-A": "1", "X-B": 2 } });
    expect(headerNames().map((i) => i.value)).toEqual(["X-A", "X-B"]);
    expect(headerValues().map((i) => i.value)).toEqual(["1", "2"]);
  });

  it("reads a JSON-string header map and tolerates junk", () => {
    setup({ headers: '{"X-J":"v"}' });
    expect(headerNames().map((i) => i.value)).toEqual(["X-J"]);
  });

  it.each([["not json"], [{}], [42]])("shows one blank row for %o", (headers) => {
    setup({ headers });
    expect(headerNames().map((i) => i.value)).toEqual([""]);
  });

  it("adds a second header row and saves both headers", async () => {
    // Regression: "+ Header" used to do nothing once a header existed, because
    // the blank row was filtered out before it could be shown.
    const state = setup({ headers: { "X-A": "1" } });
    await userEvent.click(screen.getByRole("button", { name: "+ Header" }));
    expect(headerNames()).toHaveLength(2);
    fireEvent.change(headerNames()[1], { target: { value: "X-B" } });
    fireEvent.change(headerValues()[1], { target: { value: "2" } });
    expect(state.data.headers).toEqual({ "X-A": "1", "X-B": "2" });
  });

  it("keeps a row on screen while its name is cleared and retyped", () => {
    const state = setup({ headers: { "X-A": "1" } });
    fireEvent.change(headerNames()[0], { target: { value: "" } });
    // The row stays, with its value, even though nothing is saved for it.
    expect(headerNames()).toHaveLength(1);
    expect(headerValues()[0].value).toBe("1");
    expect(state.data.headers).toEqual({});
    fireEvent.change(headerNames()[0], { target: { value: "X-Z" } });
    expect(state.data.headers).toEqual({ "X-Z": "1" });
  });

  it("removes a header and leaves a blank row after the last one", async () => {
    const state = setup({ headers: { "X-A": "1", "X-B": "2" } });
    const removeButtons = () =>
      screen.getAllByRole("button", { name: "×" }).filter((b) => b.closest(".flex.gap-1"));
    await userEvent.click(removeButtons()[0]);
    expect(state.data.headers).toEqual({ "X-B": "2" });
    await userEvent.click(removeButtons()[0]);
    expect(state.data.headers).toEqual({});
    expect(headerNames().map((i) => i.value)).toEqual([""]);
  });
});

describe("hold audio while waiting", () => {
  it("prefers a prompt and disables hold music while one is chosen", async () => {
    const state = setup({ waitMoh: "jazz" });
    expect(within(field("Music on hold")).getByRole("combobox")).toHaveTextContent("jazz");
    await choose("Prompt", "Please hold");
    expect(state.data).toMatchObject({ waitPromptId: "p1", waitMoh: undefined });
    expect(within(field("Music on hold")).getByRole("combobox")).toBeDisabled();
    await choose("Prompt", "— none —");
    expect(state.data.waitPromptId).toBeUndefined();
    await choose("Music on hold", "jazz");
    expect(state.data.waitMoh).toBe("jazz");
    await choose("Music on hold", "— none —");
    expect(state.data.waitMoh).toBeUndefined();
  });

  it("keeps the current hold music when the prompt is cleared", async () => {
    const state = setup({ waitPromptId: "p1", waitMoh: "jazz" });
    await choose("Prompt", "— none —");
    expect(state.data).toMatchObject({ waitPromptId: undefined, waitMoh: "jazz" });
  });
});

describe("response mappings", () => {
  it("starts with one blank row when nothing is mapped", () => {
    setup({ mappings: "bogus" });
    expect(mappingPaths().map((i) => i.value)).toEqual([""]);
  });

  it("drops empty stored rows and keeps partial ones", () => {
    setup({ mappings: [{ path: "$.a", var: "a" }, { path: "", var: "" }, { var: "only" }, { path: "$.p" }] });
    expect(mappingPaths().map((i) => i.value)).toEqual(["$.a", "", "$.p"]);
    expect(mappingVars().map((i) => i.value)).toEqual(["a", "only", ""]);
  });

  it("adds a second mapping and saves both", async () => {
    // Regression: "+ Mapping" used to do nothing once a mapping existed.
    const state = setup({ mappings: [{ path: "$.data", var: "result" }] });
    await userEvent.click(screen.getByRole("button", { name: "+ Mapping" }));
    expect(mappingPaths()).toHaveLength(2);
    fireEvent.change(mappingPaths()[1], { target: { value: "$.data.agent" } });
    fireEvent.change(mappingVars()[1], { target: { value: "agent" } });
    expect(state.data.mappings).toEqual([
      { path: "$.data", var: "result" },
      { path: "$.data.agent", var: "agent" },
    ]);
  });

  it("removes mappings down to one blank row", async () => {
    const state = setup({ mappings: [{ path: "$.a", var: "a" }] });
    const removeBtn = () => screen.getAllByRole("button", { name: "×" }).at(-1)!;
    await userEvent.click(removeBtn());
    expect(state.data.mappings).toEqual([]);
    expect(mappingPaths().map((i) => i.value)).toEqual([""]);
  });
});

describe("test request", () => {
  it("refuses to send when no URL was ever set", async () => {
    setup({});
    await userEvent.click(screen.getByRole("button", { name: "Send GET request" }));
    expect(toastError).toHaveBeenCalledWith("URL required");
  });

  it("sends once for a double click that lands before the button re-renders", async () => {
    apiPost.mockResolvedValue({ status: 200, body: "{}" });
    setup({ url: "https://x" });
    const btn = screen.getByRole("button", { name: "Send GET request" });
    act(() => {
      btn.click();
      btn.click();
    });
    expect(await screen.findByText("200")).toBeInTheDocument();
    expect(apiPost).toHaveBeenCalledTimes(1);
  });

  it("refuses to send without a URL", async () => {
    setup({ url: "  " });
    await userEvent.click(screen.getByRole("button", { name: "Send GET request" }));
    expect(toastError).toHaveBeenCalledWith("URL required");
    expect(apiPost).not.toHaveBeenCalled();
  });

  it("sends the configured request and previews mapped variables", async () => {
    apiPost.mockResolvedValue({ status: 200, body: JSON.stringify({ data: { agent: "101", n: null } }) });
    setup({
      method: "post",
      url: " https://crm/lookup ",
      body: '{"p":"1"}',
      headers: { "X-A": "1" },
      authType: "header",
      secretId: "sec1",
      authHeader: "X-Key",
      timeoutMs: 2000,
      mappings: [
        { path: "$.data.agent", var: "agent" },
        { path: "$.data.missing.deep", var: "nope" },
        { path: "$", var: "whole" },
        { path: "data.n", var: "n" },
        { path: "$x", var: "" },
      ],
    });
    await userEvent.click(screen.getByRole("button", { name: "Send POST request" }));
    await waitFor(() => expect(apiPost).toHaveBeenCalled());
    expect(apiPost).toHaveBeenCalledWith("/api/v1/admin/flows/test-http", {
      method: "POST",
      url: "https://crm/lookup",
      headers: { "X-A": "1" },
      body: '{"p":"1"}',
      timeoutMs: 2000,
      authType: "header",
      secretId: "sec1",
      authHeader: "X-Key",
    });
    expect(await screen.findByText("200")).toHaveClass("badge-ok");
    const preview = JSON.parse(screen.getByText("Mapped variables").nextElementSibling!.textContent!);
    expect(preview).toEqual({ http_status: "200", agent: "101", nope: "", whole: "[object Object]", n: "" });
    expect(toastSuccess).toHaveBeenCalledWith("HTTP 200");
  });

  it("omits auth and body that do not apply, and shows a non-JSON reply", async () => {
    apiPost.mockResolvedValue({ status: 503, body: "upstream down" });
    setup({ url: "https://x", body: "ignored for GET" });
    await userEvent.click(screen.getByRole("button", { name: "Send GET request" }));
    await waitFor(() => expect(apiPost).toHaveBeenCalled());
    expect(apiPost.mock.calls[0][1]).toEqual({
      method: "GET",
      url: "https://x",
      headers: {},
      body: undefined,
      timeoutMs: 3000,
      authType: undefined,
      secretId: undefined,
      authHeader: undefined,
    });
    expect(await screen.findByText("503")).toHaveClass("badge-err");
    expect(screen.getByText("upstream down")).toBeInTheDocument();
    expect(JSON.parse(screen.getByText("Mapped variables").nextElementSibling!.textContent!)).toEqual({
      http_status: "503",
    });
  });

  it("treats a JSON scalar reply as having nothing to map", async () => {
    apiPost.mockResolvedValue({ status: 302, body: "42" });
    setup({ url: "https://x", mappings: [{ path: "$.a", var: "a" }] });
    await userEvent.click(screen.getByRole("button", { name: "Send GET request" }));
    expect(await screen.findByText("302")).toHaveClass("badge-err");
    expect(JSON.parse(screen.getByText("Mapped variables").nextElementSibling!.textContent!)).toEqual({
      http_status: "302",
    });
  });

  it("shows the error and allows a retry after a failed request", async () => {
    apiPost.mockRejectedValueOnce(new Error("timeout"));
    setup({ url: "https://x" });
    await userEvent.click(screen.getByRole("button", { name: "Send GET request" }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("timeout"));
    expect(screen.getByText("timeout")).toBeInTheDocument();
    expect(screen.queryByText("Status:")).toBeNull();

    apiPost.mockResolvedValueOnce({ status: 204, body: "" });
    await userEvent.click(screen.getByRole("button", { name: "Send GET request" }));
    expect(await screen.findByText("204")).toBeInTheDocument();
  });

  it("ignores a second click while a request is in flight", async () => {
    let resolve!: (v: { status: number; body: string }) => void;
    apiPost.mockReturnValue(new Promise((r) => (resolve = r)));
    setup({ url: "https://x" });
    const btn = screen.getByRole("button", { name: "Send GET request" });
    fireEvent.click(btn);
    await waitFor(() => expect(screen.getByRole("button", { name: "Sending…" })).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "Sending…" }));
    expect(apiPost).toHaveBeenCalledTimes(1);
    resolve({ status: 200, body: "{}" });
    expect(await screen.findByText("200")).toBeInTheDocument();
  });
});
