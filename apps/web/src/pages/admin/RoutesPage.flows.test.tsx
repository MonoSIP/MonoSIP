import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

/** Flow tests for the admin Routes page: inbound and outbound CRUD, edit round-trips and failures. */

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

import { RoutesPage } from "./RoutesPage";

type In = { id: string; did: string; callerPattern: string | null; destType: string; destId: string | null; priority: number };
type Out = {
  id: string;
  name: string;
  pattern: string;
  enabled: boolean;
  trunkIds: string[];
  requiredPermission: string;
  stripPrefix?: number;
  prepend?: string;
};

function seed(inbound: In[], outbound: Out[], lists: Record<string, unknown[]> = {}) {
  apiGet.mockImplementation(async (path: string) => {
    const list = lists[path.replace("/api/v1/admin/", "")];
    if (list) return list;
    if (path === "/api/v1/admin/routes/inbound") return inbound;
    if (path === "/api/v1/admin/routes/outbound") return outbound;
    if (path === "/api/v1/admin/trunks") {
      return [
        { id: "t1", name: "Main SIP" },
        { id: "t2", name: "Backup SIP" },
      ];
    }
    return [];
  });
}

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <RoutesPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

async function chooseOption(combobox: HTMLElement, name: string) {
  await userEvent.click(combobox);
  await userEvent.click(await screen.findByRole("option", { name }));
}

function section(title: string) {
  return screen.getByRole("heading", { name: title }).closest("section") ?? document.body;
}

async function openCreate(index: 0 | 1) {
  await screen.findByRole("heading", { name: "routes.title" });
  await userEvent.click(screen.getAllByRole("button", { name: "common.create" })[index]!);
  return within(await screen.findByRole("dialog"));
}

/** Answers the delete confirmation and returns the text it asked. */
async function confirmDelete() {
  const ask = await screen.findByRole("alertdialog");
  const text = ask.textContent ?? "";
  await userEvent.click(within(ask).getByRole("button", { name: "Delete" }));
  return text;
}

const calls = (p: string) => apiGet.mock.calls.filter(([x]) => x === p).length;

const IN_ROW: In = { id: "in1", did: "902120000000", callerPattern: "_0532.", destType: "queue", destId: "800", priority: 10 };
const OUT_ROW: Out = {
  id: "o1",
  name: "Cell out",
  pattern: "_05XXXXXXXXX",
  enabled: true,
  trunkIds: ["t1", "t2"],
  requiredPermission: "mobile",
  stripPrefix: 1,
  prepend: "9",
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe("RoutesPage inbound", () => {
  it("renders caller and destination fallbacks", async () => {
    seed([IN_ROW, { id: "in2", did: "default", callerPattern: null, destType: "hangup", destId: null, priority: 100 }], []);
    renderPage();

    const row = (await screen.findByText("902120000000")).closest("tr") as HTMLElement;
    expect(within(row).getByText("_0532.")).toBeInTheDocument();
    expect(within(row).getByText("Queue: 800")).toBeInTheDocument();
    const fallback = screen.getByText("default").closest("tr") as HTMLElement;
    expect(within(fallback).getByText("*")).toBeInTheDocument();
    expect(within(fallback).getByText("Hangup")).toBeInTheDocument();
  });

  it("names each route's target instead of showing the stored type and id", async () => {
    const row = (id: string, destType: string, destId: string | null): In => ({
      id,
      did: `did-${id}`,
      callerPattern: null,
      destType,
      destId,
      priority: 1,
    });
    seed(
      [
        row("a", "queue", "800"),
        row("b", "extension", "ext-uuid"),
        row("c", "voicemail", "101"),
        row("d", "ring_group", "600"),
        row("e", "flow", "flow-uuid"),
        row("f", "schedule", "sched-uuid"),
        row("g", "flow", "deleted-flow"),
        row("h", "external", "+905551112233"),
        row("i", "queue", null),
        row("j", "conference", "9"),
      ],
      [],
      {
        queues: [{ id: "q1", number: "800", name: "Support" }],
        extensions: [{ id: "ext-uuid", number: "101", name: "Alice" }],
        "ring-groups": [{ id: "r1", number: "600", name: "Front desk" }],
        flows: [{ id: "flow-uuid", name: "Main menu" }],
        schedules: [{ id: "sched-uuid", name: "Business hours" }],
      },
    );
    renderPage();

    const cell = (id: string) => within(screen.getByText(`did-${id}`).closest("tr") as HTMLElement);
    expect(await screen.findByText("Queue: 800 — Support")).toBeInTheDocument();
    expect(await screen.findByText("Extension: 101 — Alice")).toBeInTheDocument();
    expect(await screen.findByText("Voicemail: 101 — Alice")).toBeInTheDocument();
    expect(await screen.findByText("Ring group: 600 — Front desk")).toBeInTheDocument();
    expect(await screen.findByText("IVR flow: Main menu")).toBeInTheDocument();
    expect(await screen.findByText("Schedule: Business hours")).toBeInTheDocument();
    // A target whose object is gone, or of a type with no list, is shown as stored.
    expect(cell("g").getByText("IVR flow: deleted-flow")).toBeInTheDocument();
    expect(cell("h").getByText("External number: +905551112233")).toBeInTheDocument();
    expect(cell("i").getByText("Queue: —")).toBeInTheDocument();
    expect(cell("j").getByText("conference: 9")).toBeInTheDocument();
  });

  it("shows a retry notice instead of an empty table when the inbound list fails to load", async () => {
    let fail = true;
    apiGet.mockImplementation(async (path: string) => {
      if (path === "/api/v1/admin/routes/inbound" && fail) throw new Error("boom");
      return path === "/api/v1/admin/routes/inbound" ? [IN_ROW] : [];
    });
    renderPage();

    const card = within(section("routes.inbound") as HTMLElement);
    expect(await card.findByRole("alert")).toHaveTextContent("Could not load this list");
    expect(card.queryByRole("table")).not.toBeInTheDocument();
    fail = false;
    await userEvent.click(card.getByRole("button", { name: "Try again" }));
    expect(await card.findByText("902120000000")).toBeInTheDocument();
  });

  it("refuses a route whose destination type needs a target when none is chosen", async () => {
    seed([], []);
    renderPage();
    const d = await openCreate(0);

    // The form opens on "IVR flow" with nothing picked.
    await userEvent.click(d.getByRole("button", { name: "common.create" }));
    expect(toastError).toHaveBeenCalledWith("Target: choose where the calls go");
    expect(apiPost).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("creates a route with every field and refetches", async () => {
    seed([], []);
    apiPost.mockResolvedValue({ id: "in9" });
    renderPage();
    const d = await openCreate(0);

    const didInput = d.getByLabelText("DID");
    expect(didInput).toHaveValue("default");
    await userEvent.clear(didInput);
    await userEvent.type(didInput, "902161112233");
    await userEvent.type(d.getByLabelText("Caller pattern"), "_0212.");
    await chooseOption(d.getByLabelText("Type"), "External number");
    await userEvent.type(d.getByPlaceholderText("+90555…"), "+905551234567");
    fireEvent.change(d.getByLabelText("Priority"), { target: { value: "5" } });
    const before = calls("/api/v1/admin/routes/inbound");
    await userEvent.click(d.getByRole("button", { name: "common.create" }));

    await waitFor(() =>
      expect(apiPost).toHaveBeenCalledWith("/api/v1/admin/routes/inbound", {
        did: "902161112233",
        callerPattern: "_0212.",
        priority: 5,
        destType: "external",
        destId: "+905551234567",
      }),
    );
    expect(toastSuccess).toHaveBeenCalledWith("Inbound route added");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await waitFor(() => expect(calls("/api/v1/admin/routes/inbound")).toBeGreaterThan(before));
  });

  it("refuses a cleared target, and sends a blank caller pattern and no target for Hangup", async () => {
    seed([], []);
    apiPost.mockResolvedValue({ id: "in9" });
    renderPage();
    const d = await openCreate(0);

    await chooseOption(d.getByLabelText("Type"), "External number");
    await userEvent.type(d.getByPlaceholderText("+90555…"), "1");
    await userEvent.clear(d.getByPlaceholderText("+90555…"));
    await userEvent.click(d.getByRole("button", { name: "common.create" }));
    expect(toastError).toHaveBeenCalledWith("Target: choose where the calls go");
    expect(apiPost).not.toHaveBeenCalled();

    await chooseOption(d.getByLabelText("Type"), "Hangup");
    await userEvent.click(d.getByRole("button", { name: "common.create" }));

    await waitFor(() => expect(apiPost).toHaveBeenCalled());
    expect(apiPost.mock.calls[0]![1]).toEqual({
      did: "default",
      callerPattern: null,
      priority: 100,
      destType: "hangup",
      destId: null,
    });
  });

  it("edits a route through PATCH and confirms the update", async () => {
    seed([IN_ROW], []);
    apiPatch.mockResolvedValue({});
    renderPage();

    const row = (await screen.findByText("902120000000")).closest("tr") as HTMLElement;
    await userEvent.click(within(row).getByRole("button", { name: "Edit" }));
    const d = within(await screen.findByRole("dialog"));
    expect(d.getByLabelText("Caller pattern")).toHaveValue("_0532.");
    await userEvent.click(d.getByRole("button", { name: "common.save" }));

    await waitFor(() =>
      expect(apiPatch).toHaveBeenCalledWith("/api/v1/admin/routes/inbound/in1", {
        did: "902120000000",
        callerPattern: "_0532.",
        priority: 10,
        destType: "queue",
        destId: "800",
      }),
    );
    expect(toastSuccess).toHaveBeenCalledWith("Inbound route updated");
  });

  it("loads a route with null caller/destination as blanks", async () => {
    seed([{ id: "in2", did: "default", callerPattern: null, destType: "hangup", destId: null, priority: 100 }], []);
    apiPatch.mockResolvedValue({});
    renderPage();

    await userEvent.click(await screen.findByRole("button", { name: "Edit" }));
    const d = within(await screen.findByRole("dialog"));
    expect(d.getByLabelText("Caller pattern")).toHaveValue("");
    await userEvent.click(d.getByRole("button", { name: "common.save" }));
    await waitFor(() => expect(apiPatch).toHaveBeenCalled());
    expect(apiPatch.mock.calls[0]![1]).toMatchObject({ callerPattern: null, destId: null, destType: "hangup" });
  });

  it("cancels an edit and the next create starts from the defaults", async () => {
    seed([IN_ROW], []);
    renderPage();

    await userEvent.click(await screen.findByRole("button", { name: "Edit" }));
    let d = within(await screen.findByRole("dialog"));
    await userEvent.click(d.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

    d = await openCreate(0);
    expect(d.getByLabelText("DID")).toHaveValue("default");
    expect(d.getByLabelText("Caller pattern")).toHaveValue("");
    expect(d.queryByRole("button", { name: "Cancel" })).not.toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("toasts a failed save and keeps the dialog open", async () => {
    seed([], []);
    apiPost.mockRejectedValue(new Error("invalid destType"));
    renderPage();
    const d = await openCreate(0);
    await chooseOption(d.getByLabelText("Type"), "Hangup");
    await userEvent.click(d.getByRole("button", { name: "common.create" }));

    await waitFor(() => expect(toastError).toHaveBeenCalledWith("invalid destType"));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("ignores a second submit while the save is in flight", async () => {
    seed([], []);
    apiPost.mockReturnValue(new Promise(() => undefined));
    renderPage();
    const d = await openCreate(0);
    await chooseOption(d.getByLabelText("Type"), "Hangup");
    await userEvent.click(d.getByRole("button", { name: "common.create" }));
    await waitFor(() => expect(apiPost).toHaveBeenCalledTimes(1));
    // A submit that still reaches the form while pending (the button is disabled) is dropped.
    fireEvent.submit(d.getByLabelText("DID").closest("form")!);
    expect(apiPost).toHaveBeenCalledTimes(1);
  });

  it("deletes a route, and toasts a failed delete", async () => {
    seed([IN_ROW], []);
    apiDelete.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error("gone"));
    renderPage();

    const row = (await screen.findByText("902120000000")).closest("tr") as HTMLElement;
    await userEvent.click(within(row).getByRole("button", { name: "common.delete" }));
    // Nothing is deleted until the question naming the route is answered.
    await screen.findByRole("alertdialog");
    expect(apiDelete).not.toHaveBeenCalled();
    expect(await confirmDelete()).toContain("inbound route 902120000000");
    await waitFor(() => expect(apiDelete).toHaveBeenCalledWith("/api/v1/admin/routes/inbound/in1"));
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("Inbound route deleted"));
    await waitFor(() => expect(calls("/api/v1/admin/routes/inbound")).toBe(2));

    const again = (await screen.findByText("902120000000")).closest("tr") as HTMLElement;
    await userEvent.click(within(again).getByRole("button", { name: "common.delete" }));
    await confirmDelete();
    // The server's own words, and the list is reloaded because the row may be gone.
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("gone"));
    await waitFor(() => expect(calls("/api/v1/admin/routes/inbound")).toBe(3));
  });

  it("keeps the route when the delete confirmation is cancelled", async () => {
    seed([IN_ROW], []);
    renderPage();

    const row = (await screen.findByText("902120000000")).closest("tr") as HTMLElement;
    await userEvent.click(within(row).getByRole("button", { name: "common.delete" }));
    const ask = await screen.findByRole("alertdialog");
    await userEvent.click(within(ask).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    expect(apiDelete).not.toHaveBeenCalled();
  });
});

describe("RoutesPage outbound", () => {
  it("shows a dash when there are no outbound routes", async () => {
    seed([], []);
    renderPage();
    await waitFor(() => expect(calls("/api/v1/admin/routes/outbound")).toBe(1));
    const card = section("routes.outbound");
    expect(await within(card as HTMLElement).findByText("—")).toBeInTheDocument();
  });

  it("lists routes with their permission and enabled flag", async () => {
    seed([], [
      OUT_ROW,
      { ...OUT_ROW, id: "o2", name: "Intl", enabled: false, requiredPermission: "international" },
      { ...OUT_ROW, id: "o3", name: "Legacy", requiredPermission: "premium" },
    ]);
    renderPage();

    const row = (await screen.findByText("Cell out")).closest("tr") as HTMLElement;
    expect(within(row).getByText("_05XXXXXXXXX")).toBeInTheDocument();
    // The permission is named, not shown as the stored key; an unknown key stays as stored.
    expect(within(row).getByText("Mobile")).toBeInTheDocument();
    expect(within(screen.getByText("Intl").closest("tr") as HTMLElement).getByText("International")).toBeInTheDocument();
    expect(within(screen.getByText("Legacy").closest("tr") as HTMLElement).getByText("premium")).toBeInTheDocument();
    expect(within(row).getByText("common.yes")).toBeInTheDocument();
    const off = screen.getByText("Intl").closest("tr") as HTMLElement;
    expect(within(off).getByText("common.no")).toBeInTheDocument();
  });

  it("creates a route with the chosen trunk, permission and enabled state", async () => {
    seed([], []);
    apiPost.mockResolvedValue({ id: "o9" });
    renderPage();
    const d = await openCreate(1);

    await userEvent.type(d.getByLabelText("Name"), "International");
    const pattern = d.getByLabelText("Pattern");
    await userEvent.clear(pattern);
    await userEvent.type(pattern, "_00.");
    await chooseOption(d.getByLabelText("Trunk"), "Backup SIP");
    await chooseOption(d.getByLabelText("Permission"), "International");
    await userEvent.click(d.getByRole("checkbox", { name: "common.enabled" }));
    const before = calls("/api/v1/admin/routes/outbound");
    await userEvent.click(d.getByRole("button", { name: "common.create" }));

    await waitFor(() =>
      expect(apiPost).toHaveBeenCalledWith("/api/v1/admin/routes/outbound", {
        name: "International",
        pattern: "_00.",
        stripPrefix: 0,
        prepend: "",
        trunkIds: ["t2"],
        requiredPermission: "international",
        enabled: false,
      }),
    );
    expect(toastSuccess).toHaveBeenCalledWith("Outbound route added");
    await waitFor(() => expect(calls("/api/v1/admin/routes/outbound")).toBeGreaterThan(before));
  });

  // Regression: with no trunk picked the page posted trunkIds [""], which the
  // API stores (min(1) is satisfied) and dialing then silently skips.
  it("refuses a route with no trunk picked and names the field", async () => {
    seed([], []);
    renderPage();
    const d = await openCreate(1);

    await userEvent.type(d.getByLabelText("Name"), "Any");
    await userEvent.click(d.getByRole("button", { name: "common.create" }));

    expect(toastError).toHaveBeenCalledWith("Trunk: choose the trunk this route dials through");
    expect(apiPost).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("shows the server's message when a save is refused", async () => {
    seed([], []);
    apiPost.mockRejectedValue(new Error("Validation failed: pattern: Invalid"));
    renderPage();
    const d = await openCreate(1);

    await userEvent.type(d.getByLabelText("Name"), "Any");
    await chooseOption(d.getByLabelText("Trunk"), "Main SIP");
    await userEvent.click(d.getByRole("button", { name: "common.create" }));

    await waitFor(() => expect(toastError).toHaveBeenCalledWith("Validation failed: pattern: Invalid"));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("shows a retry notice instead of an empty table when the outbound list fails to load", async () => {
    let fail = true;
    apiGet.mockImplementation(async (path: string) => {
      if (path === "/api/v1/admin/routes/outbound" && fail) throw new Error("boom");
      return path === "/api/v1/admin/routes/outbound" ? [OUT_ROW] : [];
    });
    renderPage();

    const card = within(section("routes.outbound") as HTMLElement);
    expect(await card.findByRole("alert")).toHaveTextContent("Could not load this list");
    expect(card.queryByRole("table")).not.toBeInTheDocument();
    fail = false;
    await userEvent.click(card.getByRole("button", { name: "Try again" }));
    expect(await card.findByText("Cell out")).toBeInTheDocument();
  });

  // Regression: editing an outbound route reset stripPrefix/prepend to 0/""
  // and dropped every failover trunk after the first, so renaming a route
  // changed what number was dialled and removed its fallbacks.
  it("keeps strip/prepend and failover trunks when an edit only renames the route", async () => {
    seed([], [OUT_ROW]);
    apiPatch.mockResolvedValue({});
    renderPage();

    const row = (await screen.findByText("Cell out")).closest("tr") as HTMLElement;
    await userEvent.click(within(row).getByRole("button", { name: "Edit" }));
    const d = within(await screen.findByRole("dialog"));
    const name = d.getByLabelText("Name");
    await userEvent.clear(name);
    await userEvent.type(name, "Mobile TR");
    await userEvent.click(d.getByRole("button", { name: "common.save" }));

    await waitFor(() =>
      expect(apiPatch).toHaveBeenCalledWith("/api/v1/admin/routes/outbound/o1", {
        name: "Mobile TR",
        pattern: "_05XXXXXXXXX",
        stripPrefix: 1,
        prepend: "9",
        trunkIds: ["t1", "t2"],
        requiredPermission: "mobile",
        enabled: true,
      }),
    );
    expect(toastSuccess).toHaveBeenCalledWith("Outbound route updated");
  });

  it("promotes a failover trunk to primary without listing it twice", async () => {
    seed([], [OUT_ROW]);
    apiPatch.mockResolvedValue({});
    renderPage();

    await userEvent.click(await screen.findByRole("button", { name: "Edit" }));
    const d = within(await screen.findByRole("dialog"));
    await chooseOption(d.getByLabelText("Trunk"), "Backup SIP");
    await userEvent.click(d.getByRole("button", { name: "common.save" }));

    await waitFor(() => expect(apiPatch).toHaveBeenCalled());
    expect(apiPatch.mock.calls[0]![1]).toMatchObject({ trunkIds: ["t2"] });
  });

  it("treats a stored route without strip/prepend or trunks as the defaults", async () => {
    seed([], [{ id: "o3", name: "Bare", pattern: "_X.", enabled: false, trunkIds: [], requiredPermission: "localFixed" }]);
    apiPatch.mockResolvedValue({});
    renderPage();

    await userEvent.click(await screen.findByRole("button", { name: "Edit" }));
    const d = within(await screen.findByRole("dialog"));
    expect(d.getByRole("checkbox", { name: "common.enabled" })).not.toBeChecked();
    // A route stored without a trunk cannot be saved until one is picked.
    await userEvent.click(d.getByRole("button", { name: "common.save" }));
    expect(toastError).toHaveBeenCalledWith("Trunk: choose the trunk this route dials through");
    expect(apiPatch).not.toHaveBeenCalled();
    await chooseOption(d.getByLabelText("Trunk"), "Main SIP");
    await userEvent.click(d.getByRole("button", { name: "common.save" }));

    await waitFor(() => expect(apiPatch).toHaveBeenCalled());
    expect(apiPatch.mock.calls[0]![1]).toMatchObject({ stripPrefix: 0, prepend: "", trunkIds: ["t1"], enabled: false });
  });

  it("forgets the kept fields after a cancelled edit", async () => {
    seed([], [OUT_ROW]);
    apiPost.mockResolvedValue({ id: "o9" });
    renderPage();

    await userEvent.click(await screen.findByRole("button", { name: "Edit" }));
    let d = within(await screen.findByRole("dialog"));
    await userEvent.click(d.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

    d = await openCreate(1);
    expect(d.getByLabelText("Pattern")).toHaveValue("_X.");
    await userEvent.type(d.getByLabelText("Name"), "Fresh");
    await chooseOption(d.getByLabelText("Trunk"), "Main SIP");
    await userEvent.click(d.getByRole("button", { name: "common.create" }));

    await waitFor(() => expect(apiPost).toHaveBeenCalled());
    expect(apiPost.mock.calls[0]![1]).toMatchObject({ stripPrefix: 0, prepend: "", trunkIds: ["t1"], requiredPermission: "localFixed", enabled: true });
  });

  it("ignores a second submit while the save is in flight", async () => {
    seed([], []);
    apiPost.mockReturnValue(new Promise(() => undefined));
    renderPage();
    const d = await openCreate(1);
    await userEvent.type(d.getByLabelText("Name"), "Slow");
    await chooseOption(d.getByLabelText("Trunk"), "Main SIP");
    await userEvent.click(d.getByRole("button", { name: "common.create" }));
    await waitFor(() => expect(apiPost).toHaveBeenCalledTimes(1));
    // A submit that still reaches the form while pending (the button is disabled) is dropped.
    fireEvent.submit(d.getByLabelText("Name").closest("form")!);
    expect(apiPost).toHaveBeenCalledTimes(1);
  });

  it("deletes a route, and toasts a failed delete", async () => {
    seed([], [OUT_ROW]);
    apiDelete.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error("locked"));
    renderPage();

    const row = (await screen.findByText("Cell out")).closest("tr") as HTMLElement;
    await userEvent.click(within(row).getByRole("button", { name: "common.delete" }));
    await screen.findByRole("alertdialog");
    expect(apiDelete).not.toHaveBeenCalled();
    expect(await confirmDelete()).toContain("outbound route Cell out");
    await waitFor(() => expect(apiDelete).toHaveBeenCalledWith("/api/v1/admin/routes/outbound/o1"));
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("Outbound route deleted"));
    await waitFor(() => expect(calls("/api/v1/admin/routes/outbound")).toBe(2));

    const again = (await screen.findByText("Cell out")).closest("tr") as HTMLElement;
    await userEvent.click(within(again).getByRole("button", { name: "common.delete" }));
    await confirmDelete();
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("locked"));
  });

  it("dismisses the outbound dialog with Escape", async () => {
    seed([], []);
    renderPage();
    await openCreate(1);
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });
});

describe("RoutesPage blacklist card", () => {
  it("links to the dedicated blacklist page", async () => {
    seed([], []);
    renderPage();
    expect(await screen.findByRole("link", { name: "nav.blacklist" })).toHaveAttribute("href", "/blacklist");
  });
});
