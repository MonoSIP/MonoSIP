import { fireEvent, render, screen } from "@testing-library/react";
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

import { DestPicker } from "./DestPicker";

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
