import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Flow tests for the admin Trunks page: list rendering, create/edit payloads
 * for both auth types, enable/status/delete row actions, the DID summary and
 * the country dial policy, plus every API failure path.
 */

const apiGet = vi.fn();
const apiPost = vi.fn();
const apiPatch = vi.fn();
const apiDelete = vi.fn();
const toastSuccess = vi.fn();
const toastError = vi.fn();
const toastMessage = vi.fn();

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
      t: (k: string, o?: { count?: number }) => (o?.count != null ? `${k}#${o.count}` : k),
      i18n: { language: "en", changeLanguage: vi.fn() },
    }),
  };
});
vi.mock("sonner", () => ({
  toast: {
    success: (...a: unknown[]) => toastSuccess(...a),
    error: (...a: unknown[]) => toastError(...a),
    message: (...a: unknown[]) => toastMessage(...a),
  },
}));

import { TrunksPage } from "./TrunksPage";

type T = Record<string, unknown> & { id: string; name: string };

const MAIN: T = {
  id: "t1",
  name: "Main SIP",
  host: "sip.carrier.net",
  port: 5080,
  transport: "tls",
  authType: "userpass",
  username: "acct01",
  callerId: "Acme <+902120000000>",
  fromDomain: "carrier.net",
  outboundProxy: "proxy.carrier.net:5060",
  register: false,
  codecs: ["g722", "ulaw"],
  maxChannels: 30,
  notes: "account 1234",
  enabled: true,
  status: "registered",
  latencyMs: 12,
};

function seed(opts: { trunks?: T[]; dids?: string[]; settings?: unknown; settingsError?: boolean } = {}) {
  apiGet.mockImplementation(async (path: string) => {
    if (path === "/api/v1/admin/trunks") return opts.trunks ?? [MAIN];
    if (path === "/api/v1/admin/routes/inbound") {
      return (opts.dids ?? []).map((did, i) => ({ id: `r${i}`, did, destType: "hangup", destId: null }));
    }
    if (path === "/api/v1/admin/settings") return opts.settings ?? { allowedCountries: ["TR"], blockedCountries: [] };
    return [];
  });
}

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <TrunksPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

async function chooseOption(combobox: HTMLElement, name: string) {
  await userEvent.click(combobox);
  await userEvent.click(await screen.findByRole("option", { name }));
}

function change(el: HTMLElement, value: string) {
  fireEvent.change(el, { target: { value } });
}

async function openCreate() {
  await screen.findByRole("heading", { name: "trunks.title" });
  await userEvent.click(screen.getByRole("button", { name: "trunks.addProvider" }));
  return within(await screen.findByRole("dialog"));
}

function submit(d: ReturnType<typeof within>) {
  fireEvent.submit(d.getByLabelText("trunks.name").closest("form") as HTMLFormElement);
}

function policyCard() {
  return within(screen.getByText("trunks.dialPolicyHint").closest("section") as HTMLElement);
}

/** Country chips render as "<code><label>"; match on the leading code. */
function chip(scope: ReturnType<typeof within>, code: string, index = 0) {
  return scope.getAllByRole("button", { name: new RegExp(`^${code}`) })[index]!;
}

const trunkCalls = () => apiGet.mock.calls.filter(([p]) => p === "/api/v1/admin/trunks").length;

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

describe("TrunksPage list", () => {
  it("renders account, caller ID, host:port, transport, status and latency", async () => {
    seed({
      trunks: [
        MAIN,
        { id: "t2", name: "IP peer", host: "10.0.0.5", authType: "ip", enabled: false, status: "unknown" },
      ],
    });
    renderPage();

    const row = (await screen.findByText("Main SIP")).closest("tr") as HTMLElement;
    expect(within(row).getByText("acct01")).toBeInTheDocument();
    expect(within(row).getByText("Acme <+902120000000>")).toBeInTheDocument();
    expect(within(row).getByText("sip.carrier.net:5080")).toBeInTheDocument();
    expect(within(row).getByText("tls")).toBeInTheDocument();
    expect(row).toHaveTextContent("Registered 12ms");
    expect(within(row).getByText("common.yes")).toBeInTheDocument();

    const ip = screen.getByText("IP peer").closest("tr") as HTMLElement;
    expect(within(ip).getByText("trunks.authIp")).toBeInTheDocument();
    expect(within(ip).getByText("10.0.0.5:5060")).toBeInTheDocument();
    expect(within(ip).getByText("udp")).toBeInTheDocument();
    expect(within(ip).getByText("common.no")).toBeInTheDocument();
    expect(within(ip).getByRole("button", { name: "trunks.enable" })).toBeInTheDocument();
  });

  it("says there are no DIDs when no inbound route exists", async () => {
    seed();
    renderPage();
    expect(await screen.findByText("trunks.noDids")).toBeInTheDocument();
  });

  it("summarises up to eight DIDs and marks the overflow", async () => {
    const dids = Array.from({ length: 10 }, (_, i) => `9021200000${i}`);
    seed({ dids: [...dids, ""] });
    renderPage();

    const summary = await screen.findByText(/trunks\.didSummary#10/);
    expect(summary).toHaveTextContent(dids.slice(0, 8).join(", "));
    expect(summary).toHaveTextContent("…");
    expect(summary).not.toHaveTextContent(dids[8]!);
  });

  it("lists a short DID set without the overflow mark", async () => {
    seed({ dids: ["902120000001"] });
    renderPage();
    const summary = await screen.findByText(/trunks\.didSummary#1/);
    expect(summary).not.toHaveTextContent("…");
  });
});

describe("TrunksPage create", () => {
  it("posts a username/password trunk with every field trimmed and normalised", async () => {
    seed({ trunks: [] });
    apiPost.mockResolvedValue({ id: "t9" });
    renderPage();
    const d = await openCreate();

    change(d.getByLabelText("trunks.name"), "  Carrier  ");
    change(d.getByLabelText("trunks.host"), " sip.example.net ");
    change(d.getByLabelText("trunks.port"), "5070");
    await chooseOption(d.getByLabelText("trunks.transport"), "TCP");
    change(d.getByLabelText("trunks.maxChannels"), "4");
    change(d.getByLabelText("trunks.username"), " user1 ");
    change(d.getByLabelText("trunks.secret"), "s3cret");
    await userEvent.click(d.getByRole("checkbox", { name: "trunks.register" }));
    change(d.getByLabelText("trunks.callerId"), "Acme<+905551112233>");
    expect(d.getByText("trunks.callerIdHint")).toBeInTheDocument();
    change(d.getByLabelText("trunks.fromDomain"), " realm.example ");
    change(d.getByLabelText("trunks.outboundProxy"), " proxy:5060 ");
    change(d.getByLabelText("trunks.codecs"), "g722, ulaw  alaw,");
    change(d.getByLabelText("trunks.notes"), "  acct 42 ");
    await userEvent.click(d.getByRole("checkbox", { name: "common.enabled" }));
    const before = trunkCalls();
    submit(d);

    await waitFor(() =>
      expect(apiPost).toHaveBeenCalledWith("/api/v1/admin/trunks", {
        name: "Carrier",
        host: "sip.example.net",
        port: 5070,
        transport: "tcp",
        authType: "userpass",
        username: "user1",
        callerId: "Acme <+905551112233>",
        fromDomain: "realm.example",
        outboundProxy: "proxy:5060",
        register: false,
        codecs: ["g722", "ulaw", "alaw"],
        maxChannels: 4,
        notes: "acct 42",
        enabled: false,
        secret: "s3cret",
      }),
    );
    // The toast says what happened, not the label of the button that was pressed.
    expect(toastSuccess).toHaveBeenCalledWith("Provider added");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await waitFor(() => expect(trunkCalls()).toBeGreaterThan(before));
  });

  it("falls back to the defaults for blank codecs and invalid numbers", async () => {
    seed({ trunks: [] });
    apiPost.mockResolvedValue({ id: "t9" });
    renderPage();
    const d = await openCreate();

    change(d.getByLabelText("trunks.name"), "Carrier");
    change(d.getByLabelText("trunks.host"), "sip.example.net");
    change(d.getByLabelText("trunks.port"), "");
    change(d.getByLabelText("trunks.maxChannels"), "0");
    change(d.getByLabelText("trunks.codecs"), " , ");
    submit(d);

    await waitFor(() => expect(apiPost).toHaveBeenCalled());
    // A new userpass trunk always sends its secret, even when blank.
    expect(apiPost.mock.calls[0]![1]).toEqual({
      name: "Carrier",
      host: "sip.example.net",
      port: 5060,
      transport: "udp",
      authType: "userpass",
      username: null,
      callerId: null,
      fromDomain: null,
      outboundProxy: null,
      register: true,
      codecs: ["ulaw", "alaw"],
      maxChannels: 1,
      notes: null,
      enabled: true,
      secret: "",
    });
  });

  it("posts an IP-authenticated trunk without credentials or registration", async () => {
    seed({ trunks: [] });
    apiPost.mockResolvedValue({ id: "t9" });
    renderPage();
    const d = await openCreate();

    change(d.getByLabelText("trunks.name"), "Peer");
    change(d.getByLabelText("trunks.host"), "10.0.0.9");
    change(d.getByLabelText("trunks.username"), "ignored");
    await chooseOption(d.getByLabelText("trunks.authType"), "trunks.authIp");
    expect(d.getByText("trunks.authIpHint")).toBeInTheDocument();
    expect(d.queryByLabelText("trunks.username")).not.toBeInTheDocument();
    change(d.getByLabelText("trunks.callerId"), "+902120000000");
    submit(d);

    await waitFor(() => expect(apiPost).toHaveBeenCalled());
    const body = apiPost.mock.calls[0]![1] as Record<string, unknown>;
    expect(body).toMatchObject({ authType: "ip", username: null, register: false, callerId: "+902120000000" });
    expect(body).not.toHaveProperty("secret");
  });

  it("flags an invalid caller ID and refuses to submit it", async () => {
    seed({ trunks: [] });
    renderPage();
    const d = await openCreate();

    change(d.getByLabelText("trunks.callerId"), "Bad;Name");
    expect(d.getByText("trunks.callerIdInvalid")).toBeInTheDocument();
    expect(d.getByLabelText("trunks.callerId")).toHaveAttribute("aria-invalid", "true");
    submit(d);
    expect(apiPost).not.toHaveBeenCalled();
  });

  it("links to the routes page for DID management", async () => {
    seed({ trunks: [] });
    renderPage();
    const d = await openCreate();
    expect(d.getByRole("link", { name: "trunks.manageDids" })).toHaveAttribute("href", "/routes");
  });

  it("toasts a failed create and keeps the form open", async () => {
    seed({ trunks: [] });
    apiPost.mockRejectedValue(new Error("host unreachable"));
    renderPage();
    const d = await openCreate();
    change(d.getByLabelText("trunks.name"), "Carrier");
    change(d.getByLabelText("trunks.host"), "sip.example.net");
    submit(d);

    await waitFor(() => expect(toastError).toHaveBeenCalledWith("host unreachable"));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("ignores a second submit while the save is in flight", async () => {
    seed({ trunks: [] });
    apiPost.mockReturnValue(new Promise(() => undefined));
    renderPage();
    const d = await openCreate();
    change(d.getByLabelText("trunks.name"), "Carrier");
    change(d.getByLabelText("trunks.host"), "sip.example.net");
    submit(d);
    await waitFor(() => expect(apiPost).toHaveBeenCalledTimes(1));
    submit(d);
    expect(apiPost).toHaveBeenCalledTimes(1);
  });
});

describe("TrunksPage edit", () => {
  it("loads every stored field and keeps the secret when left blank", async () => {
    seed();
    apiPatch.mockResolvedValue({});
    renderPage();

    await userEvent.click(await screen.findByRole("button", { name: "common.edit" }));
    const d = within(await screen.findByRole("dialog"));
    expect(screen.getByRole("heading", { name: "trunks.edit" })).toBeInTheDocument();
    expect(d.getByLabelText("trunks.secret (trunks.secretKeep)")).toHaveValue("");
    expect(d.getByLabelText("trunks.codecs")).toHaveValue("g722,ulaw");
    submit(d);

    await waitFor(() =>
      expect(apiPatch).toHaveBeenCalledWith("/api/v1/admin/trunks/t1", {
        name: "Main SIP",
        host: "sip.carrier.net",
        port: 5080,
        transport: "tls",
        authType: "userpass",
        username: "acct01",
        callerId: "Acme <+902120000000>",
        fromDomain: "carrier.net",
        outboundProxy: "proxy.carrier.net:5060",
        register: false,
        codecs: ["g722", "ulaw"],
        maxChannels: 30,
        notes: "account 1234",
        enabled: true,
      }),
    );
    expect(toastSuccess).toHaveBeenCalledWith("Saved");
  });

  it("sends a newly typed secret on edit", async () => {
    seed();
    apiPatch.mockResolvedValue({});
    renderPage();

    await userEvent.click(await screen.findByRole("button", { name: "common.edit" }));
    const d = within(await screen.findByRole("dialog"));
    change(d.getByLabelText("trunks.secret (trunks.secretKeep)"), "rotated");
    submit(d);

    await waitFor(() => expect(apiPatch).toHaveBeenCalled());
    expect(apiPatch.mock.calls[0]![1]).toMatchObject({ secret: "rotated" });
  });

  it("fills form defaults for a sparsely stored trunk", async () => {
    seed({ trunks: [{ id: "t3", name: "Old", host: "old.example", transport: "", authType: "", enabled: true, status: "?" }] });
    apiPatch.mockResolvedValue({});
    renderPage();

    await userEvent.click(await screen.findByRole("button", { name: "common.edit" }));
    const d = within(await screen.findByRole("dialog"));
    submit(d);

    await waitFor(() => expect(apiPatch).toHaveBeenCalled());
    expect(apiPatch.mock.calls[0]![1]).toEqual({
      name: "Old",
      host: "old.example",
      port: 5060,
      transport: "udp",
      authType: "userpass",
      username: null,
      callerId: null,
      fromDomain: null,
      outboundProxy: null,
      register: true,
      codecs: ["ulaw", "alaw"],
      maxChannels: 10,
      notes: null,
      enabled: true,
    });
  });

  it("closes on Escape and the next create starts blank", async () => {
    seed();
    renderPage();

    await userEvent.click(await screen.findByRole("button", { name: "common.edit" }));
    await screen.findByRole("dialog");
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

    const d = await openCreate();
    expect(d.getByLabelText("trunks.name")).toHaveValue("");
    expect(d.getByLabelText("trunks.secret")).toBeRequired();
  });

  it("closes the editor when the trunk being edited is deleted", async () => {
    seed();
    apiDelete.mockResolvedValue({});
    renderPage();

    const row = (await screen.findByText("Main SIP")).closest("tr") as HTMLElement;
    await userEvent.click(within(row).getByRole("button", { name: "common.edit" }));
    await screen.findByRole("dialog");
    // The modal makes the table inert to pointer users; drive the handler directly.
    fireEvent.click(within(row).getByRole("button", { name: "common.delete", hidden: true }));
    await confirmDelete();

    await waitFor(() => expect(apiDelete).toHaveBeenCalledWith("/api/v1/admin/trunks/t1"));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });
});

describe("TrunksPage row actions", () => {
  it("enables a disabled trunk and refetches", async () => {
    seed({ trunks: [{ ...MAIN, enabled: false }] });
    apiPatch.mockResolvedValue({});
    renderPage();

    await userEvent.click(await screen.findByRole("button", { name: "trunks.enable" }));
    await waitFor(() => expect(apiPatch).toHaveBeenCalledWith("/api/v1/admin/trunks/t1", { enabled: true }));
    await waitFor(() => expect(trunkCalls()).toBe(2));
  });

  it("toasts a failed enable toggle", async () => {
    seed();
    apiPatch.mockRejectedValue(new Error("locked"));
    renderPage();

    await userEvent.click(await screen.findByRole("button", { name: "trunks.disable" }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("locked"));
  });

  it("announces the probed status with and without latency", async () => {
    seed();
    apiGet.mockImplementationOnce(async () => [MAIN]);
    renderPage();
    const base = apiGet.getMockImplementation()!;
    let probe = 0;
    apiGet.mockImplementation(async (path: string) => {
      if (path.endsWith("/status")) {
        probe += 1;
        return probe === 1 ? { status: "reachable", latencyMs: 0 } : { status: "unreachable" };
      }
      return base(path);
    });

    await userEvent.click(await screen.findByRole("button", { name: "trunks.status" }));
    await waitFor(() => expect(toastMessage).toHaveBeenCalledWith("Reachable · 0ms"));
    await userEvent.click(screen.getByRole("button", { name: "trunks.status" }));
    await waitFor(() => expect(toastMessage).toHaveBeenCalledWith("Unreachable"));
    expect(apiGet).toHaveBeenCalledWith("/api/v1/admin/trunks/t1/status");
  });

  it("toasts a failed status probe", async () => {
    seed();
    renderPage();
    await screen.findByText("Main SIP");
    const base = apiGet.getMockImplementation()!;
    apiGet.mockImplementation(async (path: string) => {
      if (path.endsWith("/status")) throw new Error("timeout");
      return base(path);
    });

    await userEvent.click(screen.getByRole("button", { name: "trunks.status" }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("timeout"));
  });

  it("confirms a delete, and toasts a failed one", async () => {
    seed();
    apiDelete.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error("in use by a route"));
    renderPage();

    await userEvent.click(await screen.findByRole("button", { name: "common.delete" }));
    // Nothing is deleted until the question naming the trunk is answered.
    await screen.findByRole("alertdialog");
    expect(apiDelete).not.toHaveBeenCalled();
    expect(await confirmDelete()).toContain("trunk Main SIP");
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("Trunk deleted"));
    await waitFor(() => expect(trunkCalls()).toBe(2));

    await userEvent.click(await screen.findByRole("button", { name: "common.delete" }));
    await confirmDelete();
    // The server's own words (which route still uses the trunk) reach the user.
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("in use by a route"));
  });

  it("keeps the trunk when the confirmation is cancelled", async () => {
    seed();
    renderPage();

    await userEvent.click(await screen.findByRole("button", { name: "common.delete" }));
    const ask = await screen.findByRole("alertdialog");
    await userEvent.click(within(ask).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    expect(apiDelete).not.toHaveBeenCalled();
  });

  it("shows a load error with a retry instead of an empty table when the list request fails", async () => {
    let fail = true;
    apiGet.mockImplementation(async (path: string) => {
      if (path === "/api/v1/admin/trunks") {
        if (fail) throw new Error("Internal error");
        return [{ id: "t9", name: "Back", host: "h.example", port: 5060, transport: "udp", authType: "ip", enabled: true, status: "lagged" }];
      }
      if (path === "/api/v1/admin/settings") return {};
      return [];
    });
    renderPage();

    const alert = await screen.findByRole("alert");
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
    fail = false;
    await userEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    const row = (await screen.findByText("Back")).closest("tr") as HTMLElement;
    // A status without a readable name is shown as stored.
    expect(row).toHaveTextContent("lagged");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("flags a host that is not a host name or address and refuses to send it", async () => {
    seed();
    renderPage();
    const d = await openCreate();

    await userEvent.type(d.getByLabelText("trunks.name"), "Bad");
    const host = d.getByLabelText("trunks.host");
    await userEvent.type(host, "bad host name!!");
    expect(host).toHaveAttribute("aria-invalid", "true");
    expect(d.getByText("Host must be a host name or an IP address")).toBeInTheDocument();
    await userEvent.type(d.getByLabelText(/^trunks.secret/), "s3cret");
    submit(d);

    expect(toastError).toHaveBeenCalledWith("Host must be a host name or an IP address");
    expect(apiPost).not.toHaveBeenCalled();

    // An IPv6 literal and a plain name are both fine.
    await userEvent.clear(host);
    await userEvent.type(host, "[[2001:db8::1]");
    expect(host).toHaveAttribute("aria-invalid", "false");
    expect(d.queryByText("Host must be a host name or an IP address")).not.toBeInTheDocument();
  });
});

describe("TrunksPage dial policy", () => {
  it("loads normalised settings and saves the edited allow/block lists", async () => {
    seed({ settings: { allowedCountries: [" tr ", "de", "TR"], blockedCountries: ["ir"] } });
    apiPatch.mockResolvedValue({});
    renderPage();

    await screen.findByText("trunks.dialPolicyHint");
    const card = policyCard();
    await waitFor(() => expect(chip(card, "DE", 0)).toHaveAttribute("aria-pressed", "true"));
    expect(chip(card, "TR", 0)).toHaveAttribute("aria-pressed", "true");
    expect(chip(card, "TR", 1)).toHaveAttribute("aria-pressed", "false");

    // Allowed: drop DE, add GB. Blocked: add TR.
    await userEvent.click(chip(card, "DE", 0));
    await userEvent.click(chip(card, "GB", 0));
    await userEvent.click(chip(card, "TR", 1));
    const settingsCalls = apiGet.mock.calls.filter(([p]) => p === "/api/v1/admin/settings").length;
    await userEvent.click(card.getByRole("button", { name: "trunks.saveDialPolicy" }));

    await waitFor(() =>
      expect(apiPatch).toHaveBeenCalledWith("/api/v1/admin/settings", {
        allowedCountries: ["TR", "GB"],
        blockedCountries: ["IR", "TR"],
      }),
    );
    expect(toastSuccess).toHaveBeenCalledWith("Saved");
    await waitFor(() =>
      expect(apiGet.mock.calls.filter(([p]) => p === "/api/v1/admin/settings").length).toBeGreaterThan(
        settingsCalls,
      ),
    );
  });

  // Regression: a code typed into the extra-ISO field (or stored in settings)
  // that is not in the common list had no chip, so it was invisible and could
  // never be removed again.
  it("shows extra ISO codes as chips that can be switched off", async () => {
    seed({ settings: { allowedCountries: ["TR", "XK"], blockedCountries: ["KP"] } });
    apiPatch.mockResolvedValue({});
    renderPage();

    await screen.findByText("trunks.dialPolicyHint");
    const card = policyCard();
    await waitFor(() => expect(card.getByRole("button", { name: "XK" })).toHaveAttribute("aria-pressed", "true"));
    expect(card.getByRole("button", { name: "KP" })).toHaveAttribute("aria-pressed", "true");

    const [allowExtra, blockExtra] = card.getAllByLabelText("trunks.extraIso");
    await userEvent.type(allowExtra!, "al");
    expect(allowExtra).toHaveValue("AL");
    await userEvent.click(card.getAllByRole("button", { name: "common.add" })[0]!);
    expect(allowExtra).toHaveValue("");
    expect(card.getByRole("button", { name: "AL" })).toHaveAttribute("aria-pressed", "true");

    await userEvent.type(blockExtra!, "cu");
    await userEvent.click(card.getAllByRole("button", { name: "common.add" })[1]!);
    expect(card.getByRole("button", { name: "CU" })).toHaveAttribute("aria-pressed", "true");

    // Turning an extra code off removes its chip.
    await userEvent.click(card.getByRole("button", { name: "XK" }));
    expect(card.queryByRole("button", { name: "XK" })).not.toBeInTheDocument();
    await userEvent.click(card.getByRole("button", { name: "KP" }));
    expect(card.queryByRole("button", { name: "KP" })).not.toBeInTheDocument();

    await userEvent.click(card.getByRole("button", { name: "trunks.saveDialPolicy" }));
    await waitFor(() =>
      expect(apiPatch).toHaveBeenCalledWith("/api/v1/admin/settings", {
        allowedCountries: ["TR", "AL"],
        blockedCountries: ["CU"],
      }),
    );
  });

  it("ignores Add with a blank extra code", async () => {
    seed();
    renderPage();
    await screen.findByText("trunks.dialPolicyHint");
    const card = policyCard();
    const before = card.getAllByRole("button").length;
    await userEvent.click(card.getAllByRole("button", { name: "common.add" })[0]!);
    await userEvent.click(card.getAllByRole("button", { name: "common.add" })[1]!);
    expect(card.getAllByRole("button")).toHaveLength(before);
  });

  it("treats ALL/INTL as allow-all and saves ALL while it stays on", async () => {
    seed({ settings: { allowedCountries: ["INTL", "DE"] } });
    apiPatch.mockResolvedValue({});
    renderPage();

    await screen.findByText("trunks.dialPolicyHint");
    const card = policyCard();
    await waitFor(() => expect(card.getByRole("checkbox", { name: "trunks.allowAllIntl" })).toBeChecked());
    expect(card.queryByText("trunks.allowedCountries")).not.toBeInTheDocument();
    await userEvent.click(card.getByRole("button", { name: "trunks.saveDialPolicy" }));

    await waitFor(() =>
      expect(apiPatch).toHaveBeenCalledWith("/api/v1/admin/settings", { allowedCountries: ["ALL"], blockedCountries: [] }),
    );
  });

  it("restores the country list when allow-all is switched off, and never saves an empty allow list", async () => {
    seed({ settings: { allowedCountries: ["ALL", "DE"] } });
    apiPatch.mockResolvedValue({});
    renderPage();

    await screen.findByText("trunks.dialPolicyHint");
    const card = policyCard();
    const all = card.getByRole("checkbox", { name: "trunks.allowAllIntl" });
    await waitFor(() => expect(all).toBeChecked());
    await userEvent.click(all);
    expect(chip(card, "DE", 0)).toHaveAttribute("aria-pressed", "true");
    await userEvent.click(chip(card, "DE", 0));
    await userEvent.click(card.getByRole("button", { name: "trunks.saveDialPolicy" }));

    await waitFor(() =>
      expect(apiPatch).toHaveBeenCalledWith("/api/v1/admin/settings", { allowedCountries: ["TR"], blockedCountries: [] }),
    );
  });

  it("defaults to TR allowed and nothing blocked when settings omit the lists", async () => {
    seed({ settings: {} });
    renderPage();
    await screen.findByText("trunks.dialPolicyHint");
    const card = policyCard();
    await waitFor(() => expect(chip(card, "TR", 0)).toHaveAttribute("aria-pressed", "true"));
    expect(chip(card, "TR", 1)).toHaveAttribute("aria-pressed", "false");
  });

  it("toasts a failed dial-policy save and ignores clicks while saving", async () => {
    seed();
    let reject: (e: Error) => void = () => undefined;
    apiPatch.mockReturnValue(new Promise((_, rej) => (reject = rej)));
    renderPage();

    await screen.findByText("trunks.dialPolicyHint");
    const save = policyCard().getByRole("button", { name: "trunks.saveDialPolicy" });
    await userEvent.click(save);
    await waitFor(() => expect(apiPatch).toHaveBeenCalledTimes(1));
    fireEvent.click(save);
    expect(apiPatch).toHaveBeenCalledTimes(1);
    reject(new Error("forbidden"));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("forbidden"));
  });
});
