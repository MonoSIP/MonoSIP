import { act, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { Modal, SectionCard, usePendingAction } from "./ui";

/**
 * A full outside primary-button press: Radix registers its listener one task
 * after mount, and for button 0 it dismisses on the click that follows the
 * pointerdown (as in a browser), not on the pointerdown alone.
 */
async function outsidePress() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
  fireEvent.pointerDown(document.body, { button: 0 });
  fireEvent.click(document.body);
}

describe("usePendingAction", () => {
  it("ignores a second run on a busy key until the first settles", async () => {
    const { result } = renderHook(() => usePendingAction());
    let finish!: () => void;
    const first = vi.fn(() => new Promise<void>((r) => (finish = r)));
    const second = vi.fn(async () => {});
    let p1!: Promise<void>;
    act(() => {
      p1 = result.current.run("k", first);
    });
    await act(async () => {
      await result.current.run("k", second);
    });
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).not.toHaveBeenCalled();
    expect(result.current.isPending("k")).toBe(true);
    await act(async () => {
      finish();
      await p1;
    });
    expect(result.current.isPending("k")).toBe(false);
    await act(async () => {
      await result.current.run("k", second);
    });
    expect(second).toHaveBeenCalledTimes(1);
  });
});

describe("SectionCard", () => {
  it("renders a titled card without an icon", () => {
    render(<SectionCard title="Plain title">body</SectionCard>);
    const heading = screen.getByRole("heading", { name: "Plain title" });
    expect(heading.querySelector("svg")).toBeNull();
  });
});

describe("Modal outside press", () => {
  it("stays open on an outside press when not dismissable", async () => {
    const onOpenChange = vi.fn();
    render(
      <Modal open onOpenChange={onOpenChange} title="Locked" dismissable={false}>
        content
      </Modal>,
    );
    await outsidePress();
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: "Locked" })).toBeInTheDocument();
  });

  it("closes on an outside press when dismissable", async () => {
    const onOpenChange = vi.fn();
    render(
      <Modal open onOpenChange={onOpenChange} title="Free">
        content
      </Modal>,
    );
    await outsidePress();
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
});
