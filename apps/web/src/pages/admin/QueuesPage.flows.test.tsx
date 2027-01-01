import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Flow tests for the admin Queues page: create with every field, member
 * ordering/penalties, language/voice coupling, edit round-trip, overflow
 * destinations, pause, delete and the API failure paths.
 */

const apiGet = vi.fn();
const apiPost = vi.fn();
const apiPatch = vi.fn();
const apiDelete = vi.fn();
const toastSuccess = vi.fn();
const toastError = vi.fn();

vi.mock("../../lib/api", () => ({
  api: {
    get: (...a: unknown[]) => apiGet(...a),
    post: (...a: unknown[]) => apiPost(...a),
    patch: (...a: unknown[]) => apiPatch(...a),
    put: vi.fn(),
    delete: (...a: unknown[]) => apiDelete(...a),
  },
}));
vi.mock("react-i18next", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-i18next")>();
  return {
    ...actual,
    useTranslation: () => ({
      t: (k: string, o?: { defaultValue?: string }) => o?.defaultValue ?? k,
      i18n: { language: "en", changeLanguage: vi.fn() },
    }),
  };
});
vi.mock("sonner", () => ({
  toast: {
    success: (...a: unknown[]) => toastSuccess(...a),
    error: (...a: unknown[]) => toastError(...a),
    message: vi.fn(),
  },
}));

import { QueuesPage } from "./QueuesPage";
import { invokeClick } from "./admin-cov.test-utils";

type Q = Record<string, unknown> & { id: string; number: string; name: string };

const EXTS = [
  { id: "e1", number: "201", name: "Ali" },
  { id: "e2", number: "202", name: "Ayse" },
  { id: "e3", number: "203", name: "Can" },
];

function seed(queues: Q[]) {
  apiGet.mockImplementation(async (path: string) => {
    if (path === "/api/v1/admin/queues") return queues;
    if (path === "/api/v1/admin/extensions") return EXTS;
    if (path === "/api/v1/admin/moh") return [{ id: "m1", name: "Jazz" }];
    return [];
  });
}

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <QueuesPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

async function chooseOption(combobox: HTMLElement, name: string) {
  await userEvent.click(combobox);
  await userEvent.click(await screen.findByRole("option", { name }));
}

function setNumber(el: HTMLElement, value: string) {
  fireEvent.change(el, { target: { value } });
}

async function openCreate() {
  await screen.findByRole("heading", { name: "queues.title" });
  await userEvent.click(screen.getByRole("button", { name: "common.create" }));
  return screen.findByRole("dialog");
}

/** Answers the delete confirmation and returns the text it asked. */
async function confirmDelete() {
  const ask = await screen.findByRole("alertdialog");
  const text = ask.textContent ?? "";
  await userEvent.click(within(ask).getByRole("button", { name: "Delete" }));
  return text;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("QueuesPage list", () => {
  it("labels members by number, penalty and pause state, with ? for unknown extensions", async () => {
    seed([
      {
        id: "q1",
        number: "800",
        name: "Sales",
        strategy: "ringall",
        callbackEnabled: false,
        members: [
          { extensionId: "e1", penalty: 0, paused: true },
          { extensionId: "gone", penalty: 2, paused: false },
        ],
      },
      { id: "q2", number: "801", name: "Bare", strategy: "linear" } as unknown as Q,
    ]);
    renderPage();

    const row = (await screen.findByText("Sales")).closest("tr") as HTMLElement;
    expect(within(row).getByText("Off")).toBeInTheDocument();
    // The stored strategy identifier is shown by its readable name.
    expect(within(row).getByText("Ring all")).toBeInTheDocument();
    expect(within(row).queryByText("ringall")).not.toBeInTheDocument();
    expect(within(row).getByRole("button", { name: "201 ⏸" })).toHaveAttribute("title", "Penalty 0");
    expect(within(row).getByRole("button", { name: "? p2" })).toBeInTheDocument();
    // A queue without a members array still renders.
    expect(screen.getByText("Bare")).toBeInTheDocument();
  });

  it("resumes a paused member and refetches", async () => {
    seed([
      { id: "q1", number: "800", name: "Sales", strategy: "ringall", members: [{ extensionId: "e1", penalty: 0, paused: true }] },
    ]);
    apiPost.mockResolvedValue({});
    renderPage();

    await userEvent.click(await screen.findByRole("button", { name: "201 ⏸" }));
    await waitFor(() =>
      expect(apiPost).toHaveBeenCalledWith("/api/v1/admin/queues/q1/members/e1/pause", { paused: false }),
    );
    await waitFor(() =>
      expect(apiGet.mock.calls.filter(([p]) => p === "/api/v1/admin/queues").length).toBeGreaterThan(1),
    );
  });

  it("toasts a failed pause toggle", async () => {
    seed([{ id: "q1", number: "800", name: "Sales", strategy: "ringall", members: [{ extensionId: "e1", penalty: 0 }] }]);
    apiPost.mockRejectedValue(new Error("not a member"));
    renderPage();

    await userEvent.click(await screen.findByRole("button", { name: "201" }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("not a member"));
  });
});

describe("QueuesPage create", () => {
  it("posts every field the form exposes", async () => {
    seed([]);
    apiPost.mockResolvedValue({ id: "q9" });
    renderPage();
    const dialog = await openCreate();
    const d = within(dialog);

    await userEvent.type(d.getByLabelText("extensions.number"), "810");
    await userEvent.type(d.getByLabelText("extensions.name"), "Support");
    await chooseOption(d.getByLabelText("queues.strategy"), "In listed order");
    setNumber(d.getByLabelText("Max wait (s)"), "60");
    setNumber(d.getByLabelText("Max callers"), "5");
    setNumber(d.getByLabelText("Agent ring (s)"), "20");
    setNumber(d.getByLabelText("Wrap-up (s)"), "3");
    await chooseOption(d.getByLabelText("Announcement language"), "Türkçe");
    await chooseOption(d.getByLabelText("Voice model"), "EMA (TR)");
    await chooseOption(d.getByLabelText("MOH class"), "Jazz");
    await userEvent.click(d.getByRole("checkbox", { name: "Queue callback" }));
    await userEvent.click(d.getByRole("checkbox", { name: "Announce hold time (TTS, MOH pauses)" }));
    await userEvent.click(d.getByRole("checkbox", { name: "Announce position (TTS ~30s, MOH pauses)" }));

    // Overflow destinations: timeout → external number, full → voicemail via the
    // extension picker, join-empty stays hangup.
    const types = d.getAllByLabelText("Type");
    await chooseOption(types[0]!, "External number");
    await userEvent.type(d.getByPlaceholderText("+90555…"), "+905551112233");
    await chooseOption(types[1]!, "Voicemail");
    await chooseOption(await d.findByLabelText("Target"), "202 — Ayse");

    // Members: add three, drop one, reorder, set a penalty.
    await userEvent.click(d.getByRole("checkbox", { name: "201" }));
    await userEvent.click(d.getByRole("checkbox", { name: "202" }));
    await userEvent.click(d.getByRole("checkbox", { name: "203" }));
    await userEvent.click(d.getByRole("checkbox", { name: "203" }));
    const items = () => within(d.getByRole("list")).getAllByRole("listitem");
    expect(items()).toHaveLength(2);
    // First row cannot move up, last row cannot move down.
    expect(within(items()[0]!).getByRole("button", { name: "↑" })).toBeDisabled();
    expect(within(items()[1]!).getByRole("button", { name: "↓" })).toBeDisabled();
    await userEvent.click(within(items()[0]!).getByRole("button", { name: "↓" }));
    expect(within(items()[0]!).getByText("202")).toBeInTheDocument();
    await userEvent.click(within(items()[1]!).getByRole("button", { name: "↑" }));
    expect(within(items()[0]!).getByText("201")).toBeInTheDocument();
    await userEvent.click(within(items()[0]!).getByRole("button", { name: "↓" }));
    setNumber(within(items()[1]!).getByRole("spinbutton"), "3");
    // Negative penalties are clamped to zero.
    setNumber(within(items()[0]!).getByRole("spinbutton"), "-4");

    await userEvent.click(d.getByRole("button", { name: "common.create" }));

    await waitFor(() => expect(apiPost).toHaveBeenCalled());
    expect(apiPost).toHaveBeenCalledWith("/api/v1/admin/queues", {
      name: "Support",
      number: "810",
      strategy: "linear",
      maxWait: 60,
      maxCallers: 5,
      memberTimeout: 20,
      wrapup: 3,
      mohId: "m1",
      callbackEnabled: true,
      announceHoldtime: false,
      announcePosition: false,
      language: "tr",
      voice: "ema-lightning",
      timeoutDestType: "external",
      timeoutDestId: "+905551112233",
      fullDestType: "voicemail",
      fullDestId: "202",
      joinemptyDestType: "hangup",
      joinemptyDestId: null,
      members: [
        { extensionId: "e2", penalty: 0, paused: false },
        { extensionId: "e1", penalty: 3, paused: false },
      ],
    });
    expect(toastSuccess).toHaveBeenCalledWith("Queue created");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("sends the defaults when only number and name are typed", async () => {
    seed([]);
    apiPost.mockResolvedValue({ id: "q9" });
    renderPage();
    const d = within(await openCreate());

    await userEvent.type(d.getByLabelText("extensions.number"), "811");
    await userEvent.type(d.getByLabelText("extensions.name"), "Plain");
    await userEvent.click(d.getByRole("button", { name: "common.create" }));

    await waitFor(() => expect(apiPost).toHaveBeenCalled());
    expect(apiPost.mock.calls[0]![1]).toMatchObject({
      strategy: "rrmemory",
      maxWait: 300,
      maxCallers: 20,
      memberTimeout: 15,
      wrapup: 5,
      mohId: null,
      callbackEnabled: false,
      announceHoldtime: true,
      announcePosition: true,
      language: null,
      voice: null,
      timeoutDestType: "hangup",
      members: [],
    });
  });

  // Regression: with a language chosen, the voice list carried both "Default"
  // ("") and voiceOptions' own "System default" ("default"), so two entries
  // meant the same thing and one of them stored a bogus voice id.
  it("offers a single default voice once a language is chosen", async () => {
    seed([]);
    renderPage();
    const d = within(await openCreate());

    await chooseOption(d.getByLabelText("Announcement language"), "English");
    await userEvent.click(d.getByLabelText("Voice model"));
    const names = (await screen.findAllByRole("option")).map((o) => o.textContent);
    expect(names).toEqual(["Default", "Female", "Male"]);
    await userEvent.keyboard("{Escape}");
  });

  it("lists every voice while the language follows the system", async () => {
    seed([]);
    renderPage();
    const d = within(await openCreate());

    await userEvent.click(d.getByLabelText("Voice model"));
    const names = (await screen.findAllByRole("option")).map((o) => o.textContent);
    expect(names).toEqual(["Default", "Female", "Male", "EMA (TR)"]);
    await userEvent.keyboard("{Escape}");
  });

  it("clears a voice the new language cannot speak, keeps one it can", async () => {
    seed([]);
    apiPost.mockResolvedValue({ id: "q9" });
    renderPage();
    const d = within(await openCreate());

    await userEvent.type(d.getByLabelText("extensions.number"), "812");
    await userEvent.type(d.getByLabelText("extensions.name"), "Voices");
    await chooseOption(d.getByLabelText("Voice model"), "EMA (TR)");
    // EMA is TR-only, so switching to English drops it.
    await chooseOption(d.getByLabelText("Announcement language"), "English");
    expect(d.getByLabelText("Voice model")).toHaveTextContent("Default");

    await chooseOption(d.getByLabelText("Voice model"), "Male");
    await chooseOption(d.getByLabelText("Announcement language"), "Türkçe");
    expect(d.getByLabelText("Voice model")).toHaveTextContent("Male");
    // Back to the system default keeps the voice too.
    await chooseOption(d.getByLabelText("Announcement language"), "System default");

    await userEvent.click(d.getByRole("button", { name: "common.create" }));
    await waitFor(() => expect(apiPost).toHaveBeenCalled());
    expect(apiPost.mock.calls[0]![1]).toMatchObject({ language: null, voice: "male" });
  });

  // Regression: create/save had no onError, so a duplicate number (409) left
  // the form open with no feedback.
  it("surfaces a failed create and keeps the form open", async () => {
    seed([]);
    apiPost.mockRejectedValue(new Error("number already in use"));
    renderPage();
    const d = within(await openCreate());

    await userEvent.type(d.getByLabelText("extensions.number"), "800");
    await userEvent.type(d.getByLabelText("extensions.name"), "Dup");
    await userEvent.click(d.getByRole("button", { name: "common.create" }));

    await waitFor(() => expect(toastError).toHaveBeenCalledWith("number already in use"));
    expect(toastSuccess).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("ignores a second submit while the create is in flight", async () => {
    seed([]);
    apiPost.mockReturnValue(new Promise(() => undefined));
    renderPage();
    const d = within(await openCreate());

    await userEvent.type(d.getByLabelText("extensions.number"), "813");
    await userEvent.type(d.getByLabelText("extensions.name"), "Slow");
    await userEvent.click(d.getByRole("button", { name: "common.create" }));
    await waitFor(() => expect(apiPost).toHaveBeenCalledTimes(1));
    await userEvent.type(d.getByLabelText("extensions.name"), "{Enter}");
    expect(apiPost).toHaveBeenCalledTimes(1);
  });

  it("resets the form when the dialog is dismissed", async () => {
    seed([]);
    renderPage();
    let d = within(await openCreate());
    await userEvent.type(d.getByLabelText("extensions.name"), "Draft");
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

    d = within(await openCreate());
    expect(d.getByLabelText("extensions.name")).toHaveValue("");
  });
});

describe("QueuesPage edit", () => {
  const full: Q = {
    id: "q1",
    number: "800",
    name: "Sales",
    strategy: "fewestcalls",
    maxWait: 120,
    maxCallers: 7,
    memberTimeout: 25,
    wrapup: 9,
    mohId: "m1",
    callbackEnabled: true,
    announceHoldtime: false,
    announcePosition: false,
    language: "tr",
    voice: "male",
    timeoutDestType: "external",
    timeoutDestId: "+90212",
    fullDestType: "voicemail",
    fullDestId: "201",
    joinemptyDestType: "external",
    joinemptyDestId: "+90216",
    members: [
      { extensionId: "e1", penalty: 1, paused: true },
      { extensionId: "gone" },
    ],
  };

  it("round-trips every stored field through PATCH", async () => {
    seed([full]);
    apiPatch.mockResolvedValue({});
    renderPage();

    await userEvent.click(await screen.findByRole("button", { name: "Edit" }));
    const d = within(await screen.findByRole("dialog"));
    expect(screen.getAllByRole("heading", { name: "Edit" }).length).toBeGreaterThan(0);
    // An unknown member renders with a ? placeholder in the order list.
    expect(within(d.getByRole("list")).getByText("?")).toBeInTheDocument();
    await userEvent.click(d.getByRole("button", { name: "common.save" }));

    await waitFor(() => expect(apiPatch).toHaveBeenCalled());
    expect(apiPatch).toHaveBeenCalledWith("/api/v1/admin/queues/q1", {
      name: "Sales",
      number: "800",
      strategy: "fewestcalls",
      maxWait: 120,
      maxCallers: 7,
      memberTimeout: 25,
      wrapup: 9,
      mohId: "m1",
      callbackEnabled: true,
      announceHoldtime: false,
      announcePosition: false,
      language: "tr",
      voice: "male",
      timeoutDestType: "external",
      timeoutDestId: "+90212",
      fullDestType: "voicemail",
      fullDestId: "201",
      joinemptyDestType: "external",
      joinemptyDestId: "+90216",
      members: [
        { extensionId: "e1", penalty: 1, paused: true },
        { extensionId: "gone", penalty: 0, paused: false },
      ],
    });
    expect(toastSuccess).toHaveBeenCalledWith("Queue updated");
  });

  it("fills defaults for a queue stored with only the required fields", async () => {
    seed([{ id: "q2", number: "802", name: "Sparse", strategy: "random" } as unknown as Q]);
    apiPatch.mockResolvedValue({});
    renderPage();

    await userEvent.click(await screen.findByRole("button", { name: "Edit" }));
    const d = within(await screen.findByRole("dialog"));
    await userEvent.click(d.getByRole("button", { name: "common.save" }));

    await waitFor(() => expect(apiPatch).toHaveBeenCalled());
    expect(apiPatch.mock.calls[0]![1]).toEqual({
      name: "Sparse",
      number: "802",
      strategy: "random",
      maxWait: 300,
      maxCallers: 20,
      memberTimeout: 15,
      wrapup: 5,
      mohId: null,
      callbackEnabled: false,
      announceHoldtime: true,
      announcePosition: true,
      language: null,
      voice: null,
      timeoutDestType: "hangup",
      timeoutDestId: null,
      fullDestType: "hangup",
      fullDestId: null,
      joinemptyDestType: "hangup",
      joinemptyDestId: null,
      members: [],
    });
  });

  it("switching an overflow back to hangup clears its target", async () => {
    seed([full]);
    apiPatch.mockResolvedValue({});
    renderPage();

    await userEvent.click(await screen.findByRole("button", { name: "Edit" }));
    const d = within(await screen.findByRole("dialog"));
    const types = d.getAllByLabelText("Type");
    await chooseOption(types[2]!, "Hangup");
    await userEvent.click(d.getByRole("button", { name: "common.save" }));

    await waitFor(() => expect(apiPatch).toHaveBeenCalled());
    expect(apiPatch.mock.calls[0]![1]).toMatchObject({ joinemptyDestType: "hangup", joinemptyDestId: null });
  });

  it("surfaces a failed save", async () => {
    seed([full]);
    apiPatch.mockRejectedValue(new Error("invalid strategy"));
    renderPage();

    await userEvent.click(await screen.findByRole("button", { name: "Edit" }));
    const d = within(await screen.findByRole("dialog"));
    await userEvent.click(d.getByRole("button", { name: "common.save" }));

    await waitFor(() => expect(toastError).toHaveBeenCalledWith("invalid strategy"));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("cancels an edit and returns to create mode", async () => {
    seed([full]);
    renderPage();

    await userEvent.click(await screen.findByRole("button", { name: "Edit" }));
    const d = within(await screen.findByRole("dialog"));
    await userEvent.click(d.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

    const again = within(await openCreate());
    expect(again.getByLabelText("extensions.number")).not.toBeDisabled();
    expect(again.queryByRole("button", { name: "Cancel" })).not.toBeInTheDocument();
  });
});

describe("QueuesPage delete", () => {
  it("confirms a delete and refetches", async () => {
    seed([{ id: "q1", number: "800", name: "Sales", strategy: "ringall", members: [] }]);
    apiDelete.mockResolvedValue({});
    renderPage();

    await userEvent.click(await screen.findByRole("button", { name: "common.delete" }));
    // Nothing is deleted until the question naming the queue is answered.
    await screen.findByRole("alertdialog");
    expect(apiDelete).not.toHaveBeenCalled();
    expect(await confirmDelete()).toContain("queue 800 — Sales");
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("Queue deleted"));
    expect(apiDelete).toHaveBeenCalledWith("/api/v1/admin/queues/q1");
  });

  it("keeps the queue when the confirmation is cancelled", async () => {
    seed([{ id: "q1", number: "800", name: "Sales", strategy: "ringall", members: [] }]);
    renderPage();

    await userEvent.click(await screen.findByRole("button", { name: "common.delete" }));
    const ask = await screen.findByRole("alertdialog");
    await userEvent.click(within(ask).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    expect(apiDelete).not.toHaveBeenCalled();
  });

  it("toasts a failed delete", async () => {
    seed([{ id: "q1", number: "800", name: "Sales", strategy: "ringall", members: [] }]);
    apiDelete.mockRejectedValue(new Error("queue in use by a route"));
    renderPage();

    await userEvent.click(await screen.findByRole("button", { name: "common.delete" }));
    await confirmDelete();
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("queue in use by a route"));
  });

  it("ignores a repeat delete click while the first is pending", async () => {
    seed([{ id: "q1", number: "800", name: "Sales", strategy: "ringall", members: [] }]);
    apiDelete.mockReturnValue(new Promise(() => undefined));
    renderPage();

    const btn = await screen.findByRole("button", { name: "common.delete" });
    await userEvent.click(btn);
    await confirmDelete();
    await waitFor(() => expect(apiDelete).toHaveBeenCalledTimes(1));
    fireEvent.click(btn);
    expect(apiDelete).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });
});

describe("QueuesPage guards and edge payloads", () => {
  it("sends null for an overflow stored with an empty destination type", async () => {
    seed([
      {
        id: "q1",
        number: "800",
        name: "Sales",
        strategy: "ringall",
        timeoutDestType: "",
        fullDestType: "",
        joinemptyDestType: "",
      },
    ]);
    apiPatch.mockResolvedValue({});
    renderPage();

    await userEvent.click(await screen.findByRole("button", { name: "Edit" }));
    const d = within(await screen.findByRole("dialog"));
    await userEvent.click(d.getByRole("button", { name: "common.save" }));

    await waitFor(() => expect(apiPatch).toHaveBeenCalled());
    expect(apiPatch.mock.calls[0]![1]).toMatchObject({
      timeoutDestType: null,
      fullDestType: null,
      joinemptyDestType: null,
    });
  });

  it("keeps the member order sane when moves race a removal or run past the edge", async () => {
    seed([
      {
        id: "q1",
        number: "800",
        name: "Sales",
        strategy: "ringall",
        members: [
          { extensionId: "e1", penalty: 0 },
          { extensionId: "e2", penalty: 0 },
          { extensionId: "e3", penalty: 0 },
        ],
      },
    ]);
    apiPatch.mockResolvedValue({});
    renderPage();

    await userEvent.click(await screen.findByRole("button", { name: "Edit" }));
    const d = within(await screen.findByRole("dialog"));
    const item = (n: string) => within(d.getByRole("list")).getByText(n).closest("li") as HTMLElement;
    const down = (n: string) => within(item(n)).getByRole("button", { name: "↓" });

    // Two queued clicks in one tick: 201 moves to the middle, then the second
    // "down" from the stale render moves it again to the end.
    const d201 = down("201");
    act(() => {
      d201.click();
      d201.click();
    });
    // 201 is now last; a stale "down" for it would run past the end: no-op.
    act(() => {
      down("202").click();
      down("202").click();
      down("202").click();
    });
    expect(within(d.getByRole("list")).getAllByRole("listitem").map((l) => l.textContent?.slice(2, 5))).toEqual([
      "203",
      "201",
      "202",
    ]);
    // 203 is removed while a queued "down" for it is still pending: the move is dropped.
    const down203 = down("203");
    act(() => {
      d.getByRole("checkbox", { name: "203" }).click();
      down203.click();
    });

    await userEvent.click(d.getByRole("button", { name: "common.save" }));
    await waitFor(() => expect(apiPatch).toHaveBeenCalled());
    expect((apiPatch.mock.calls[0]![1] as { members: Array<{ extensionId: string }> }).members.map((m) => m.extensionId)).toEqual([
      "e1",
      "e2",
    ]);
  });

  it("deletes another queue while one delete is pending, but not the pending one twice", async () => {
    seed([
      { id: "q1", number: "800", name: "Sales", strategy: "ringall", members: [] },
      { id: "q2", number: "801", name: "Support", strategy: "ringall", members: [] },
    ]);
    apiDelete.mockReturnValue(new Promise(() => undefined));
    renderPage();

    const rowOf = (name: string) => screen.getByText(name).closest("tr") as HTMLElement;
    await screen.findByText("Support");
    await userEvent.click(within(rowOf("Sales")).getByRole("button", { name: "common.delete" }));
    await confirmDelete();
    await waitFor(() => expect(apiDelete).toHaveBeenCalledTimes(1));

    const pendingBtn = within(rowOf("Sales")).getByRole("button", { name: "common.delete" });
    await waitFor(() => expect(pendingBtn).toBeDisabled());
    invokeClick(pendingBtn);
    expect(apiDelete).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();

    await userEvent.click(within(rowOf("Support")).getByRole("button", { name: "common.delete" }));
    await confirmDelete();
    await waitFor(() => expect(apiDelete).toHaveBeenCalledTimes(2));
    expect(apiDelete).toHaveBeenLastCalledWith("/api/v1/admin/queues/q2");
  });

  it("drops a second form submit while the create is in flight", async () => {
    seed([]);
    apiPost.mockReturnValue(new Promise(() => undefined));
    renderPage();
    const dialog = await openCreate();
    const d = within(dialog);

    await userEvent.type(d.getByLabelText("extensions.number"), "813");
    await userEvent.type(d.getByLabelText("extensions.name"), "Slow");
    await userEvent.click(d.getByRole("button", { name: "common.create" }));
    await waitFor(() => expect(d.getByRole("button", { name: "common.create" })).toBeDisabled());
    fireEvent.submit(dialog.querySelector("form")!);
    expect(apiPost).toHaveBeenCalledTimes(1);
  });

  it("drops a second form submit while the save is in flight", async () => {
    seed([{ id: "q1", number: "800", name: "Sales", strategy: "ringall", members: [] }]);
    apiPatch.mockReturnValue(new Promise(() => undefined));
    renderPage();

    await userEvent.click(await screen.findByRole("button", { name: "Edit" }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "common.save" }));
    await waitFor(() => expect(within(dialog).getByRole("button", { name: "common.save" })).toBeDisabled());
    fireEvent.submit(dialog.querySelector("form")!);
    expect(apiPatch).toHaveBeenCalledTimes(1);
  });

  it("shows a load error with a retry instead of an empty table when the list request fails", async () => {
    let fail = true;
    apiGet.mockImplementation(async (path: string) => {
      if (path === "/api/v1/admin/queues") {
        if (fail) throw new Error("Internal error");
        return [{ id: "q1", number: "800", name: "Sales", strategy: "ringall", members: [] }];
      }
      return [];
    });
    renderPage();

    const alert = await screen.findByRole("alert");
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
    fail = false;
    await userEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Sales")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("shows an unknown stored strategy as stored", async () => {
    seed([{ id: "q1", number: "800", name: "Sales", strategy: "wrandom", members: [] }]);
    renderPage();
    expect(await screen.findByText("wrandom")).toBeInTheDocument();
  });

  it.each([
    ["-5", "negative"],
    ["2.5", "fractional"],
  ])("refuses a max wait of %s (%s) and names the field", async (value) => {
    seed([]);
    renderPage();
    const dialog = await openCreate();
    const d = within(dialog);

    await userEvent.type(d.getByLabelText("extensions.number"), "813");
    await userEvent.type(d.getByLabelText("extensions.name"), "Wait");
    setNumber(d.getByLabelText("Max wait (s)"), value);
    // The browser's own min check is bypassed here; the page must still refuse.
    fireEvent.submit(dialog.querySelector("form")!);

    expect(toastError).toHaveBeenCalledWith("Max wait must be a whole number of seconds, 0 or more");
    expect(apiPost).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("refuses an overflow destination whose type needs a target when none is chosen", async () => {
    seed([]);
    renderPage();
    const dialog = await openCreate();
    const d = within(dialog);

    await userEvent.type(d.getByLabelText("extensions.number"), "813");
    await userEvent.type(d.getByLabelText("extensions.name"), "Lost");
    // Second "Type" select belongs to the Full overflow picker.
    await chooseOption(d.getAllByLabelText("Type")[1]!, "External number");
    await userEvent.click(d.getByRole("button", { name: "common.create" }));

    expect(toastError).toHaveBeenCalledWith("Full overflow: choose a target");
    expect(apiPost).not.toHaveBeenCalled();
  });
});
