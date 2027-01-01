import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { deferred, pickOption, renderPage, ue } from "./admin-flows.test-utils";
import { invokeClick } from "./admin-cov.test-utils";

const apiGet = vi.fn();
const apiPost = vi.fn();
const apiPatch = vi.fn();
const apiPut = vi.fn();
const apiDelete = vi.fn();
const toastSuccess = vi.fn();
const toastError = vi.fn();
const lang = vi.hoisted(() => ({ value: "en" }));

vi.mock("../../lib/api", () => ({
  api: {
    get: (...a: unknown[]) => apiGet(...a),
    post: (...a: unknown[]) => apiPost(...a),
    patch: (...a: unknown[]) => apiPatch(...a),
    put: (...a: unknown[]) => apiPut(...a),
    delete: (...a: unknown[]) => apiDelete(...a),
  },
}));
vi.mock("react-i18next", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-i18next")>();
  return {
    ...actual,
    useTranslation: () => ({
      t: (k: string, o?: Record<string, unknown>) =>
        o && "year" in o ? `${k}:${String(o.year)}:${String(o.count)}` : k,
      i18n: { language: lang.value, changeLanguage: vi.fn() },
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

import { SchedulesPage } from "./SchedulesPage";

vi.setConfig({ testTimeout: 20_000 });

type Sched = Record<string, unknown> & { id: string; name: string };
let schedules: Sched[];
let holidays: Array<Record<string, unknown>>;

beforeEach(() => {
  vi.clearAllMocks();
  lang.value = "en";
  schedules = [
    {
      id: "s1",
      name: "Office",
      timezone: "Europe/Istanbul",
      overrideMode: "auto",
      openDestType: "queue",
      openDestId: "800",
      lunchDestType: null,
      closedDestType: "voicemail",
      closedDestId: "201",
      holidayDestType: "hangup",
      ranges: [
        { id: "r1", dayOfWeek: 1, startTime: "09:00", endTime: "12:00", status: "open" },
        { id: "r2", dayOfWeek: 1, startTime: "12:00", endTime: "13:00", status: "lunch" },
      ],
    },
    { id: "s2", name: "Night", overrideMode: "closed", overrideUntil: "2027-01-02T03:04:00.000Z" } as Sched,
  ];
  holidays = [
    { id: "h2", scheduleId: null, date: "2027-05-19", name: "Youth Day", halfDay: false },
    { id: "h1", scheduleId: "s1", date: "2027-01-01", name: "New Year", halfDay: true },
    { id: "h3", scheduleId: "s2", date: "2027-04-23", name: "Other schedule", halfDay: false },
  ];
  apiGet.mockImplementation(async (path: string) => {
    if (path === "/api/v1/admin/schedules") return schedules;
    if (path === "/api/v1/admin/holidays") return holidays;
    const m = /^\/api\/v1\/admin\/schedules\/([^/]+)\/status$/.exec(path);
    if (m) return { status: m[1] === "s1" ? "open" : "closed", at: "now" };
    if (path === "/api/v1/admin/queues") return [{ id: "q1", number: "800", name: "Sales" }];
    if (path === "/api/v1/admin/flows") return [{ id: "f1", name: "Main IVR" }];
    return [];
  });
  apiPatch.mockResolvedValue({});
  apiPut.mockResolvedValue({});
  apiPost.mockResolvedValue({});
  apiDelete.mockResolvedValue({});
});

async function openEditor(name: string) {
  const row = (await screen.findByText(name)).closest("tr") as HTMLElement;
  await ue().click(within(row).getByRole("button", { name: "Edit" }));
  return screen.findByRole("dialog", { name: "Schedule details" });
}

function count(path: string) {
  return apiGet.mock.calls.filter((c) => c[0] === path).length;
}

describe("SchedulesPage list and create", () => {
  it("shows the empty state", async () => {
    schedules = [];
    renderPage(<SchedulesPage />);
    expect(
      await screen.findByText("schedules.empty"),
    ).toBeInTheDocument();
  });

  it("shows each schedule with its range count", async () => {
    renderPage(<SchedulesPage />);
    const r1 = (await screen.findByText("Office")).closest("tr") as HTMLElement;
    expect(within(r1).getByText("2")).toBeInTheDocument();
    const r2 = screen.getByText("Night").closest("tr") as HTMLElement;
    expect(within(r2).getByText("0")).toBeInTheDocument();
  });

  it("opens the new schedule's editor once the list includes it", async () => {
    apiPost.mockImplementation(async () => {
      schedules = [...schedules, { id: "s3", name: "Weekend", overrideMode: "auto", ranges: [] }];
      return { id: "s3" };
    });
    renderPage(<SchedulesPage />);
    const user = ue();
    await user.click(await screen.findByRole("button", { name: "common.create" }));
    const dialog = await screen.findByRole("dialog", { name: "Create schedule" });
    fireEvent.change(within(dialog).getByLabelText("schedules.newName"), { target: { value: "Weekend" } });
    await user.click(within(dialog).getByRole("button", { name: "common.create" }));
    expect(await screen.findByRole("dialog", { name: "Schedule details" })).toBeInTheDocument();
    expect(toastSuccess).toHaveBeenCalledWith("common.created");
    expect(screen.getByLabelText("schedules.name")).toHaveValue("Weekend");
    // A new schedule starts on the one destination type that needs no target.
    expect(apiPost).toHaveBeenCalledWith(
      "/api/v1/admin/schedules",
      expect.objectContaining({ name: "Weekend", openDestType: "hangup", closedDestType: "hangup" }),
    );
  });

  it("refuses to create a schedule without a name", async () => {
    renderPage(<SchedulesPage />);
    const user = ue();
    await user.click(await screen.findByRole("button", { name: "common.create" }));
    const dialog = await screen.findByRole("dialog", { name: "Create schedule" });
    fireEvent.change(within(dialog).getByLabelText("schedules.newName"), { target: { value: "   " } });
    await user.click(within(dialog).getByRole("button", { name: "common.create" }));
    expect(toastError).toHaveBeenCalledWith("Enter a name for the schedule.");
    expect(apiPost).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: "Create schedule" })).toBeInTheDocument();
  });

  it("says the list could not be loaded instead of showing the empty state, and retries", async () => {
    const ok = apiGet.getMockImplementation()!;
    let fail = true;
    apiGet.mockImplementation(async (path: string) => {
      if (fail && path === "/api/v1/admin/schedules") throw new Error("boom");
      return ok(path);
    });
    renderPage(<SchedulesPage />);
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Could not load this list");
    expect(screen.queryByText("schedules.empty")).toBeNull();
    fail = false;
    await ue().click(within(alert).getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Office")).toBeInTheDocument();
  });

  it("toasts the create error and keeps the form", async () => {
    apiPost.mockRejectedValue(new Error("Name taken"));
    renderPage(<SchedulesPage />);
    const user = ue();
    await user.click(await screen.findByRole("button", { name: "common.create" }));
    const dialog = await screen.findByRole("dialog", { name: "Create schedule" });
    fireEvent.change(within(dialog).getByLabelText("schedules.newName"), { target: { value: "Office" } });
    await user.click(within(dialog).getByRole("button", { name: "common.create" }));
    // Regression: create had no error handler.
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("Name taken"));
    expect(screen.getByRole("dialog", { name: "Create schedule" })).toBeInTheDocument();
  });

  it("ignores a repeat create while pending", async () => {
    const d = deferred<unknown>();
    apiPost.mockReturnValue(d.promise);
    renderPage(<SchedulesPage />);
    const user = ue();
    await user.click(await screen.findByRole("button", { name: "common.create" }));
    const dialog = await screen.findByRole("dialog", { name: "Create schedule" });
    fireEvent.change(within(dialog).getByLabelText("schedules.newName"), { target: { value: "Slow" } });
    await user.click(within(dialog).getByRole("button", { name: "common.create" }));
    await waitFor(() => expect(apiPost).toHaveBeenCalledTimes(1));
    fireEvent.submit(within(dialog).getByLabelText("schedules.newName").closest("form")!);
    expect(apiPost).toHaveBeenCalledTimes(1);
    d.resolve({ id: "s9" });
  });
});

describe("SchedulesPage delete", () => {
  it("confirms and deletes from the list row", async () => {
    renderPage(<SchedulesPage />);
    const row = (await screen.findByText("Night")).closest("tr") as HTMLElement;
    const user = ue();
    await user.click(within(row).getByRole("button", { name: "common.delete" }));
    const confirm = await screen.findByRole("alertdialog");
    expect(within(confirm).getByText("schedules.confirmDelete")).toBeInTheDocument();
    await user.click(within(confirm).getByRole("button", { name: "common.delete" }));
    await waitFor(() => expect(apiDelete).toHaveBeenCalledWith("/api/v1/admin/schedules/s2"));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    await waitFor(() => expect(count("/api/v1/admin/schedules")).toBe(2));
    expect(toastSuccess).toHaveBeenCalledWith("Schedule deleted");
  });

  it("cancels the confirmation without deleting", async () => {
    renderPage(<SchedulesPage />);
    const row = (await screen.findByText("Night")).closest("tr") as HTMLElement;
    const user = ue();
    await user.click(within(row).getByRole("button", { name: "common.delete" }));
    const confirm = await screen.findByRole("alertdialog");
    await user.click(within(confirm).getByRole("button", { name: "common.cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    expect(apiDelete).not.toHaveBeenCalled();
  });

  it("deletes from inside the editor and toasts a failure", async () => {
    apiDelete.mockRejectedValueOnce(new Error("Used by a route"));
    renderPage(<SchedulesPage />);
    const dialog = await openEditor("Office");
    const user = ue();
    const del = within(dialog).getAllByRole("button", { name: "common.delete" });
    await user.click(del[del.length - 1]!);
    const confirm = await screen.findByRole("alertdialog");
    await user.click(within(confirm).getByRole("button", { name: "common.delete" }));
    // Regression: remove had no error handler.
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("Used by a route"));
    expect(apiDelete).toHaveBeenCalledWith("/api/v1/admin/schedules/s1");
    expect(toastSuccess).not.toHaveBeenCalled();
    // The list is read again after a refusal too: the schedule may already be gone.
    await waitFor(() => expect(count("/api/v1/admin/schedules")).toBe(2));
  });

  it("ignores a repeat confirm while the delete is pending", async () => {
    const d = deferred<unknown>();
    apiDelete.mockReturnValue(d.promise);
    renderPage(<SchedulesPage />);
    const row = (await screen.findByText("Night")).closest("tr") as HTMLElement;
    const user = ue();
    await user.click(within(row).getByRole("button", { name: "common.delete" }));
    const confirm = await screen.findByRole("alertdialog");
    const btn = within(confirm).getByRole("button", { name: "common.delete" });
    // Fire twice before React re-renders the pending state.
    fireEvent.click(btn);
    fireEvent.click(btn);
    await waitFor(() => expect(apiDelete).toHaveBeenCalledTimes(1));
    // Reopened for another schedule while the first delete is in flight, the
    // confirm is locked, and even a press that gets past it is refused.
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    const other = screen.getByText("Office").closest("tr") as HTMLElement;
    fireEvent.click(within(other).getByRole("button", { name: "common.delete" }));
    const again = within(await screen.findByRole("alertdialog")).getByRole("button", { name: "common.delete" });
    expect(again).toBeDisabled();
    invokeClick(again);
    expect(apiDelete).toHaveBeenCalledTimes(1);
    d.resolve({});
  });
});

describe("SchedulesPage editor", () => {
  it("loads the schedule, its status and only its holidays, sorted by date", async () => {
    renderPage(<SchedulesPage />);
    const dialog = await openEditor("Office");
    expect(within(dialog).getByLabelText("schedules.name")).toHaveValue("Office");
    expect(within(dialog).getByLabelText("schedules.timezone")).toBeDisabled();
    // The current state is named in words, not as the stored value.
    expect(await within(dialog).findByText("Open")).toBeInTheDocument();
    expect(within(dialog).queryByText("open")).toBeNull();
    expect(within(dialog).getAllByLabelText("schedules.from").map((i) => (i as HTMLInputElement).value)).toEqual([
      "09:00",
      "12:00",
    ]);
    const items = within(dialog)
      .getAllByRole("listitem")
      .map((li) => li.textContent);
    expect(items[0]).toContain("2027-01-01 — New Year (½)");
    expect(items[1]).toContain("2027-05-19 — Youth Day");
    expect(items.join()).not.toContain("Other schedule");
    // Day labels follow the UI language.
    expect(within(dialog).getAllByRole("combobox", { name: "schedules.day" })[0]).toHaveTextContent("Mon");
  });

  it("uses Turkish day names in a Turkish UI", async () => {
    lang.value = "tr";
    renderPage(<SchedulesPage />);
    const dialog = await openEditor("Office");
    expect(within(dialog).getAllByRole("combobox", { name: "schedules.day" })[0]).toHaveTextContent("Pzt");
  });

  it("shows the active override end and an empty ranges/holidays state", async () => {
    holidays = [];
    renderPage(<SchedulesPage />);
    const dialog = await openEditor("Night");
    expect(within(dialog).getByText(/Active until/)).toBeInTheDocument();
    expect(within(dialog).getAllByText("—")).toHaveLength(2);
  });

  it("edits ranges and destinations, then saves the full schedule", async () => {
    renderPage(<SchedulesPage />);
    const dialog = await openEditor("Office");
    const user = ue();
    fireEvent.change(within(dialog).getByLabelText("schedules.name"), { target: { value: "Office HQ" } });
    await pickOption(within(dialog).getAllByRole("combobox", { name: "schedules.day" })[0]!, "Tue");
    fireEvent.change(within(dialog).getAllByLabelText("schedules.from")[0]!, { target: { value: "08:30" } });
    fireEvent.change(within(dialog).getAllByLabelText("schedules.to")[0]!, { target: { value: "11:45" } });
    await pickOption(within(dialog).getAllByRole("combobox", { name: "schedules.status" })[1]!, "schedules.openHours");
    await user.click(within(dialog).getByRole("button", { name: "schedules.addRange" }));
    await pickOption(within(dialog).getAllByRole("combobox", { name: "schedules.status" })[2]!, "schedules.lunch");
    // Delete the second range (rows' delete buttons come first, the footer delete is last).
    await user.click(within(dialog).getAllByRole("button", { name: "common.delete" })[1]!);
    // Lunch → IVR flow "Main IVR"; holiday → external number.
    await pickOption(within(dialog).getAllByRole("combobox", { name: "Type" })[1]!, "IVR flow");
    await pickOption(within(dialog).getAllByRole("combobox", { name: "Target" })[1]!, "Main IVR");
    await pickOption(within(dialog).getAllByRole("combobox", { name: "Type" })[3]!, "External number");
    fireEvent.change(within(dialog).getByLabelText("Number"), { target: { value: "+905551112233" } });
    // Open → hangup clears its target.
    await pickOption(within(dialog).getAllByRole("combobox", { name: "Type" })[0]!, "Hangup");

    await user.click(within(dialog).getByRole("button", { name: "common.save" }));
    await waitFor(() => expect(apiPatch).toHaveBeenCalled());
    expect(apiPatch).toHaveBeenCalledWith("/api/v1/admin/schedules/s1", {
      name: "Office HQ",
      timezone: "Europe/Istanbul",
      ranges: [
        { dayOfWeek: 2, startTime: "08:30", endTime: "11:45", status: "open" },
        { dayOfWeek: 1, startTime: "09:00", endTime: "18:00", status: "lunch" },
      ],
      openDestType: "hangup",
      openDestId: null,
      lunchDestType: "flow",
      lunchDestId: "f1",
      closedDestType: "voicemail",
      closedDestId: "201",
      holidayDestType: "external",
      holidayDestId: "+905551112233",
    });
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("common.saved"));
  });

  it("replaces ranges with the weekday preset", async () => {
    renderPage(<SchedulesPage />);
    const dialog = await openEditor("Night");
    await ue().click(within(dialog).getByRole("button", { name: "schedules.presetWeekdays" }));
    expect(within(dialog).getAllByLabelText("schedules.from")).toHaveLength(15);
    await ue().click(within(dialog).getByRole("button", { name: "common.save" }));
    await waitFor(() => expect(apiPatch).toHaveBeenCalled());
    const body = apiPatch.mock.calls[0]![1] as { ranges: Array<{ dayOfWeek: number; status: string }> };
    expect(new Set(body.ranges.map((r) => r.dayOfWeek))).toEqual(new Set([1, 2, 3, 4, 5]));
    expect(body.ranges.filter((r) => r.status === "lunch")).toHaveLength(5);
    // Night has no destinations stored: none is turned into a type that needs a target.
    expect(apiPatch.mock.calls[0]![1]).toMatchObject({
      openDestType: "hangup",
      openDestId: null,
      lunchDestType: "hangup",
      lunchDestId: null,
      closedDestType: "hangup",
      closedDestId: null,
      holidayDestType: "hangup",
      holidayDestId: null,
    });
  });

  it("opens a schedule stored with a target but no type as the flow its calls go to, and saves it unchanged", async () => {
    schedules = [
      { id: "s5", name: "Legacy", overrideMode: "auto", openDestId: "f1", closedDestId: "f1", ranges: [] } as Sched,
    ];
    renderPage(<SchedulesPage />);
    const dialog = await openEditor("Legacy");
    const types = within(dialog).getAllByRole("combobox", { name: "Type" });
    expect(types.map((c) => c.textContent)).toEqual(["IVR flow", "IVR flow", "IVR flow", "IVR flow"]);
    await waitFor(() =>
      expect(within(dialog).getAllByRole("combobox", { name: "Target" }).map((c) => c.textContent)).toEqual([
        "Main IVR",
        "Main IVR",
        "Main IVR",
        "Main IVR",
      ]),
    );
    await ue().click(within(dialog).getByRole("button", { name: "common.save" }));
    await waitFor(() => expect(apiPatch).toHaveBeenCalled());
    // Lunch and holiday had no type of their own: they follow the closed destination, as calls do.
    expect(apiPatch.mock.calls[0]![1]).toMatchObject({
      openDestType: "flow",
      openDestId: "f1",
      lunchDestType: "flow",
      lunchDestId: "f1",
      closedDestType: "flow",
      closedDestId: "f1",
      holidayDestType: "flow",
      holidayDestId: "f1",
    });
  });

  it("opens a schedule with neither type nor target as Hangup, and keeps lunch and holiday types of their own", async () => {
    schedules = [
      {
        id: "s6",
        name: "Bare",
        overrideMode: "auto",
        lunchDestType: "queue",
        lunchDestId: "800",
        holidayDestType: "external",
        ranges: [],
      } as Sched,
    ];
    renderPage(<SchedulesPage />);
    const dialog = await openEditor("Bare");
    expect(within(dialog).getAllByRole("combobox", { name: "Type" }).map((c) => c.textContent)).toEqual([
      "Hangup",
      "Queue",
      "Hangup",
      "External number",
    ]);
    await ue().click(within(dialog).getByRole("button", { name: "common.save" }));
    await waitFor(() => expect(apiPatch).toHaveBeenCalled());
    expect(apiPatch.mock.calls[0]![1]).toMatchObject({
      openDestType: "hangup",
      openDestId: null,
      lunchDestType: "queue",
      lunchDestId: "800",
      closedDestType: "hangup",
      closedDestId: null,
      holidayDestType: "external",
      holidayDestId: null,
    });
  });

  it("shows a state it does not know as stored", async () => {
    const ok = apiGet.getMockImplementation()!;
    apiGet.mockImplementation(async (path: string) =>
      path.endsWith("/status") ? { status: "maintenance", at: "now" } : ok(path),
    );
    renderPage(<SchedulesPage />);
    const dialog = await openEditor("Office");
    expect(await within(dialog).findByText("maintenance")).toBeInTheDocument();
  });

  it("ignores a repeat save while the first is pending", async () => {
    const d = deferred<unknown>();
    apiPatch.mockReturnValue(d.promise);
    renderPage(<SchedulesPage />);
    const dialog = await openEditor("Office");
    const btn = within(dialog).getByRole("button", { name: "common.save" });
    await ue().click(btn);
    await waitFor(() => expect(btn).toBeDisabled());
    // Even a press that gets past the disabled button is refused.
    invokeClick(btn);
    expect(apiPatch).toHaveBeenCalledTimes(1);
    d.resolve({});
  });

  it("refuses to save without a name", async () => {
    renderPage(<SchedulesPage />);
    const dialog = await openEditor("Office");
    fireEvent.change(within(dialog).getByLabelText("schedules.name"), { target: { value: " " } });
    await ue().click(within(dialog).getByRole("button", { name: "common.save" }));
    expect(toastError).toHaveBeenCalledWith("Enter a name for the schedule.");
    expect(apiPatch).not.toHaveBeenCalled();
  });

  it("refuses to save a range that does not end after it starts, marking its times", async () => {
    renderPage(<SchedulesPage />);
    const dialog = await openEditor("Office");
    const from = () => within(dialog).getAllByLabelText("schedules.from");
    const to = () => within(dialog).getAllByLabelText("schedules.to");
    expect(to()[1]).not.toHaveAttribute("aria-invalid");
    fireEvent.change(to()[1]!, { target: { value: "11:00" } });
    expect(from()[1]).toHaveAttribute("aria-invalid", "true");
    expect(to()[1]).toHaveAttribute("aria-invalid", "true");
    expect(to()[0]).not.toHaveAttribute("aria-invalid");
    await ue().click(within(dialog).getByRole("button", { name: "common.save" }));
    expect(toastError).toHaveBeenCalledWith("Weekly hours, row 2: the end time must be after the start time.");
    expect(apiPatch).not.toHaveBeenCalled();

    // Equal start and end is an empty range as well.
    fireEvent.change(to()[1]!, { target: { value: "12:00" } });
    await ue().click(within(dialog).getByRole("button", { name: "common.save" }));
    expect(apiPatch).not.toHaveBeenCalled();

    fireEvent.change(to()[1]!, { target: { value: "12:30" } });
    await ue().click(within(dialog).getByRole("button", { name: "common.save" }));
    await waitFor(() => expect(apiPatch).toHaveBeenCalledTimes(1));
  });

  it("toasts a save error and ignores Save while pending", async () => {
    const d = deferred<unknown>();
    apiPatch.mockReturnValueOnce(d.promise);
    renderPage(<SchedulesPage />);
    const dialog = await openEditor("Office");
    const save = within(dialog).getByRole("button", { name: "common.save" });
    await ue().click(save);
    await waitFor(() => expect(save).toBeDisabled());
    fireEvent.click(save);
    expect(apiPatch).toHaveBeenCalledTimes(1);
    d.reject(new Error("Overlapping ranges"));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("Overlapping ranges"));
  });

  it("sets overrides with and without an end time, keeping unsaved edits", async () => {
    renderPage(<SchedulesPage />);
    const dialog = await openEditor("Office");
    const user = ue();
    fireEvent.change(within(dialog).getAllByLabelText("schedules.from")[0]!, { target: { value: "07:00" } });

    await user.click(within(dialog).getByRole("button", { name: "schedules.closed" }));
    await waitFor(() =>
      expect(apiPut).toHaveBeenCalledWith("/api/v1/admin/schedules/s1/override", { overrideMode: "closed", overrideUntil: null }),
    );
    expect(toastSuccess).toHaveBeenCalledWith("Override updated");
    await waitFor(() => expect(count("/api/v1/admin/schedules")).toBe(2));
    // Regression: the refetch after an override used to reset the editor.
    expect(within(dialog).getAllByLabelText("schedules.from")[0]).toHaveValue("07:00");

    fireEvent.change(within(dialog).getByLabelText("Override until (optional)"), { target: { value: "2027-02-03T04:05" } });
    await user.click(within(dialog).getByRole("button", { name: "schedules.open" }));
    await waitFor(() =>
      expect(apiPut).toHaveBeenLastCalledWith("/api/v1/admin/schedules/s1/override", {
        overrideMode: "open",
        overrideUntil: new Date("2027-02-03T04:05").toISOString(),
      }),
    );
    // "auto" never carries an end time.
    await waitFor(() => expect(within(dialog).getByRole("button", { name: "schedules.auto" })).toBeEnabled());
    await user.click(within(dialog).getByRole("button", { name: "schedules.auto" }));
    await waitFor(() =>
      expect(apiPut).toHaveBeenLastCalledWith("/api/v1/admin/schedules/s1/override", { overrideMode: "auto", overrideUntil: null }),
    );
  });

  it("toasts an override error and ignores clicks while one is pending", async () => {
    const d = deferred<unknown>();
    apiPut.mockReturnValueOnce(d.promise);
    renderPage(<SchedulesPage />);
    const dialog = await openEditor("Office");
    const btn = within(dialog).getByRole("button", { name: "schedules.open" });
    fireEvent.click(btn);
    await waitFor(() => expect(btn).toBeDisabled());
    fireEvent.click(btn);
    // Any override button's handler refuses while one override is in flight.
    invokeClick(within(dialog).getByRole("button", { name: "schedules.closed" }));
    expect(apiPut).toHaveBeenCalledTimes(1);
    d.reject(new Error("Not allowed"));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("Not allowed"));
  });

  it("clears the override end time when another schedule is opened", async () => {
    renderPage(<SchedulesPage />);
    let dialog = await openEditor("Office");
    fireEvent.change(within(dialog).getByLabelText("Override until (optional)"), { target: { value: "2027-02-03T04:05" } });
    await ue().keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    dialog = await openEditor("Night");
    // Regression: Office's end time used to be sent with Night's override.
    expect(within(dialog).getByLabelText("Override until (optional)")).toHaveValue("");
    await ue().click(within(dialog).getByRole("button", { name: "schedules.open" }));
    await waitFor(() =>
      expect(apiPut).toHaveBeenCalledWith("/api/v1/admin/schedules/s2/override", { overrideMode: "open", overrideUntil: null }),
    );
  });

  it("closes the editor with Escape", async () => {
    renderPage(<SchedulesPage />);
    await openEditor("Office");
    await ue().keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });
});

describe("SchedulesPage holidays", () => {
  it("adds a holiday for the open schedule and clears the form", async () => {
    renderPage(<SchedulesPage />);
    const dialog = await openEditor("Office");
    const user = ue();
    fireEvent.change(within(dialog).getByLabelText("Date"), { target: { value: "2027-10-29" } });
    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "Republic Day" } });
    await user.click(within(dialog).getByRole("checkbox", { name: "schedules.halfDay" }));
    await user.click(within(dialog).getAllByRole("button", { name: "common.create" })[0]!);
    await waitFor(() =>
      expect(apiPost).toHaveBeenCalledWith("/api/v1/admin/holidays", {
        scheduleId: "s1",
        date: "2027-10-29",
        name: "Republic Day",
        halfDay: true,
      }),
    );
    await waitFor(() => expect(within(dialog).getByLabelText("Name")).toHaveValue(""));
    expect(within(dialog).getByRole("checkbox", { name: "schedules.halfDay" })).not.toBeChecked();
    await waitFor(() => expect(count("/api/v1/admin/holidays")).toBe(2));
  });

  it("does not submit without a date or name, and ignores a repeat submit while pending", async () => {
    const d = deferred<unknown>();
    apiPost.mockReturnValue(d.promise);
    renderPage(<SchedulesPage />);
    const dialog = await openEditor("Office");
    const form = within(dialog).getByLabelText("Date").closest("form")!;
    fireEvent.submit(form);
    expect(apiPost).not.toHaveBeenCalled();
    fireEvent.change(within(dialog).getByLabelText("Date"), { target: { value: "2027-10-29" } });
    fireEvent.submit(form);
    expect(apiPost).not.toHaveBeenCalled();
    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "X" } });
    fireEvent.submit(form);
    await waitFor(() => expect(apiPost).toHaveBeenCalledTimes(1));
    fireEvent.submit(form);
    expect(apiPost).toHaveBeenCalledTimes(1);
    d.reject(new Error("Duplicate date"));
    // Regression: addHoliday had no error handler.
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("Duplicate date"));
  });

  const deleteHoliday = async (dialog: HTMLElement, answer = "Delete") => {
    const li = within(dialog).getByText(/New Year/).closest("li") as HTMLElement;
    await ue().click(within(li).getByRole("button", { name: "common.delete" }));
    const confirm = await screen.findByRole("alertdialog");
    const text = confirm.textContent;
    await ue().click(within(confirm).getByRole("button", { name: answer }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    return text;
  };

  it("asks before deleting a holiday, naming it, and deletes nothing when cancelled", async () => {
    renderPage(<SchedulesPage />);
    const dialog = await openEditor("Office");
    expect(await deleteHoliday(dialog, "Cancel")).toContain("Delete holiday 2027-01-01 — New Year?");
    expect(apiDelete).not.toHaveBeenCalled();
  });

  it("deletes a confirmed holiday and says so; a refusal shows the server's message", async () => {
    renderPage(<SchedulesPage />);
    const dialog = await openEditor("Office");
    await deleteHoliday(dialog);
    await waitFor(() => expect(apiDelete).toHaveBeenCalledWith("/api/v1/admin/holidays/h1"));
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("Holiday deleted"));
    await waitFor(() => expect(count("/api/v1/admin/holidays")).toBe(2));
    apiDelete.mockRejectedValueOnce(new Error("Holiday not found"));
    await deleteHoliday(dialog);
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("Holiday not found"));
    expect(toastSuccess).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(count("/api/v1/admin/holidays")).toBe(3));
  });

  it("says the holidays could not be loaded instead of showing none, and retries", async () => {
    const ok = apiGet.getMockImplementation()!;
    let fail = true;
    apiGet.mockImplementation(async (path: string) => {
      if (fail && path === "/api/v1/admin/holidays") throw new Error("boom");
      return ok(path);
    });
    renderPage(<SchedulesPage />);
    const dialog = await openEditor("Office");
    const alert = await within(dialog).findByRole("alert");
    expect(alert).toHaveTextContent("Could not load this list");
    fail = false;
    await ue().click(within(alert).getByRole("button", { name: "Try again" }));
    expect(await within(dialog).findByText(/New Year/)).toBeInTheDocument();
  });

  it("loads the Turkish holiday pack for this year and next", async () => {
    const year = new Date().getFullYear();
    apiPost.mockImplementation(async (_p: string, body: { year: number }) => ({ inserted: 15, year: body.year }));
    renderPage(<SchedulesPage />);
    const dialog = await openEditor("Office");
    await ue().click(within(dialog).getByRole("button", { name: "schedules.trPack" }));
    await waitFor(() => expect(apiPost).toHaveBeenCalledTimes(2));
    expect(apiPost).toHaveBeenNthCalledWith(1, "/api/v1/admin/holidays/tr-pack", { scheduleId: "s1", year, locale: "en" });
    expect(apiPost).toHaveBeenNthCalledWith(2, "/api/v1/admin/holidays/tr-pack", { scheduleId: "s1", year: year + 1, locale: "en" });
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith(`schedules.trPackDone:${year + 1}:15`));
    await waitFor(() => expect(count("/api/v1/admin/holidays")).toBe(2));
  });

  it("toasts a holiday pack failure and still refreshes", async () => {
    apiPost.mockRejectedValue(new Error("Pack missing"));
    renderPage(<SchedulesPage />);
    const dialog = await openEditor("Office");
    await ue().click(within(dialog).getByRole("button", { name: "schedules.trPack" }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("Pack missing"));
    await waitFor(() => expect(count("/api/v1/admin/holidays")).toBe(2));
  });
});
