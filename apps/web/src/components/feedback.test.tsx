import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { LoadError, useConfirmDelete } from "./feedback";

describe("LoadError", () => {
  it("says the list failed to load and offers a retry", async () => {
    const retry = vi.fn();
    render(<LoadError onRetry={retry} className="x" />);
    expect(screen.getByRole("alert")).toHaveTextContent("Could not load this list");
    await userEvent.click(screen.getByRole("button", { name: /Try again/ }));
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it("has no retry button when nothing can be retried", () => {
    render(<LoadError />);
    expect(screen.queryByRole("button")).toBeNull();
  });
});

function Harness({ run }: { run: () => void }) {
  const { confirmDelete, dialog } = useConfirmDelete();
  return (
    <>
      <button onClick={() => confirmDelete("queue 300", run)}>ask</button>
      {dialog}
    </>
  );
}

describe("useConfirmDelete", () => {
  it("runs the delete only after the user confirms", async () => {
    const run = vi.fn();
    render(<Harness run={run} />);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    await userEvent.click(screen.getByText("ask"));
    expect(screen.getByRole("alertdialog")).toHaveTextContent("Delete queue 300? This cannot be undone.");
    expect(run).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Delete" }));
    expect(run).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("does nothing when the user cancels", async () => {
    const run = vi.fn();
    render(<Harness run={run} />);
    await userEvent.click(screen.getByText("ask"));
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(run).not.toHaveBeenCalled();
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });
});
