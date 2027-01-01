import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";

/**
 * DestPicker's type handler on its own. Radix Select never reports the value it
 * already holds, so a plain <select> that always reports stands in for
 * SelectField here: re-picking the current type must keep the target, except
 * for Hangup, which has none.
 */

vi.mock("../lib/api", () => ({
  api: { get: vi.fn(async () => [{ id: "q1", number: "801", name: "Sales" }]) },
}));
vi.mock("./ui", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./ui")>();
  return {
    ...actual,
    SelectField: ({
      label,
      value,
      onValueChange,
      options,
    }: {
      label: string;
      value: string;
      onValueChange: (v: string) => void;
      options: Array<{ value: string; label: string }>;
    }) => (
      <label>
        {label}
        <select value={value} onChange={(e) => onValueChange(e.target.value)}>
          {options.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      </label>
    ),
  };
});

import { DestPicker, destNeedsTarget, destTypeLabel } from "./DestPicker";
import i18n from "../i18n";

function setup(destType: string, destId: string | null) {
  const onChange = vi.fn();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <DestPicker destType={destType} destId={destId} onChange={onChange} />
    </QueryClientProvider>,
  );
  return onChange;
}

describe("DestPicker type changes", () => {
  it("keeps the target when the current type is reported again", () => {
    const onChange = setup("queue", "801");
    fireEvent.change(screen.getByLabelText("Type"), { target: { value: "queue" } });
    expect(onChange).toHaveBeenLastCalledWith("queue", "801");
  });

  it("drops the target when the type really changes", () => {
    const onChange = setup("queue", "801");
    fireEvent.change(screen.getByLabelText("Type"), { target: { value: "external" } });
    expect(onChange).toHaveBeenLastCalledWith("external", null);
  });

  it("never keeps a target for Hangup, even when re-reported", () => {
    const onChange = setup("hangup", "stale");
    fireEvent.change(screen.getByLabelText("Type"), { target: { value: "hangup" } });
    expect(onChange).toHaveBeenLastCalledWith("hangup", null);
  });
});

/** The target is a text field until its list has loaded; wait for the select. */
async function targetSelect(): Promise<HTMLSelectElement> {
  await waitFor(() => expect(screen.getByLabelText("Target").tagName).toBe("SELECT"));
  return screen.getByLabelText("Target") as HTMLSelectElement;
}

describe("DestPicker stored targets", () => {
  const UUID = "3f2b8c1e-0000-4000-8000-000000000001";

  it("shows a target stored as the row id as selected, and leaves it as stored", async () => {
    vi.mocked((await import("../lib/api")).api.get).mockResolvedValueOnce([
      { id: UUID, number: "100", name: "Reception" },
      { id: "other", number: "101", name: "Alice" },
    ]);
    const onChange = setup("voicemail", UUID);
    const target = await targetSelect();
    expect(target.value).toBe(UUID);
    expect(target.options[target.selectedIndex].textContent).toBe("100 — Reception");
    // Displaying a stored value never writes anything back.
    expect(onChange).not.toHaveBeenCalled();
    // The other rows keep their number as value.
    fireEvent.change(target, { target: { value: "101" } });
    expect(onChange).toHaveBeenLastCalledWith("voicemail", "101");
  });

  it("shows a target stored as the number as selected", async () => {
    setup("queue", "801");
    const target = await targetSelect();
    expect(target.value).toBe("801");
    expect(target.options[target.selectedIndex].textContent).toBe("801 — Sales");
  });

  it("keeps a target whose object no longer exists visible", async () => {
    const onChange = setup("ring_group", "gone-id");
    const target = await targetSelect();
    expect(target.value).toBe("gone-id");
    expect(target.options[target.selectedIndex].textContent).toBe("gone-id (not found)");
    expect(onChange).not.toHaveBeenCalled();
  });

  it("clears the target when the empty option is picked", async () => {
    const onChange = setup("extension", "801");
    fireEvent.change(await targetSelect(), { target: { value: "" } });
    expect(onChange).toHaveBeenLastCalledWith("extension", null);
  });
});

describe("DestPicker labels", () => {
  it("translates the free-text field and its placeholder", async () => {
    await i18n.changeLanguage("tr");
    try {
      setup("external", null);
      expect(screen.getByLabelText("Numara")).toBeInTheDocument();
      const { api } = await import("../lib/api");
      vi.mocked(api.get).mockResolvedValueOnce([]);
      setup("flow", null);
      await waitFor(() => expect(screen.getByPlaceholderText("Numara veya kimlik")).toBeInTheDocument());
      expect(screen.getByLabelText("Hedef")).toBeInTheDocument();
      expect(destTypeLabel("ring_group")).toBe("Çalma grubu");
    } finally {
      await i18n.changeLanguage("en");
    }
  });

  it("names stored destination types and says which need a target", () => {
    expect(destTypeLabel("extension")).toBe("Extension");
    expect(destTypeLabel("hangup")).toBe("Hangup");
    expect(destTypeLabel("custom_thing")).toBe("custom_thing");
    expect(destTypeLabel(null)).toBe("—");
    expect(destNeedsTarget("queue")).toBe(true);
    expect(destNeedsTarget("hangup")).toBe(false);
    expect(destNeedsTarget(null)).toBe(false);
  });
});
