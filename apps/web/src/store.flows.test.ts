import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** Theme/actor state flows of the global store, loaded fresh per test. */
describe("store", () => {
  beforeEach(() => {
    vi.resetModules();
    localStorage.clear();
    document.documentElement.classList.remove("light");
  });
  afterEach(() => {
    localStorage.clear();
    document.documentElement.classList.remove("light");
  });

  it("boots in light mode when light was saved", async () => {
    localStorage.setItem("monosip_theme", "light");
    const { useStore } = await import("./store");
    expect(useStore.getState().theme).toBe("light");
    expect(document.documentElement.classList.contains("light")).toBe(true);
  });

  // Regression: any saved string was cast straight into the theme, so a stale
  // value such as "blue" became the Radix appearance.
  it("falls back to dark for an unknown saved theme", async () => {
    localStorage.setItem("monosip_theme", "blue");
    const { useStore } = await import("./store");
    expect(useStore.getState().theme).toBe("dark");
    expect(document.documentElement.classList.contains("light")).toBe(false);
  });

  it("toggles dark → light → dark and persists each step", async () => {
    const { useStore } = await import("./store");
    expect(useStore.getState().theme).toBe("dark");
    useStore.getState().toggleTheme();
    expect(useStore.getState().theme).toBe("light");
    expect(localStorage.getItem("monosip_theme")).toBe("light");
    useStore.getState().toggleTheme();
    expect(useStore.getState().theme).toBe("dark");
    expect(localStorage.getItem("monosip_theme")).toBe("dark");
    expect(document.documentElement.classList.contains("light")).toBe(false);
  });

  it("sets and clears the signed-in actor", async () => {
    const { useStore } = await import("./store");
    useStore.getState().setActor({ type: "extension", id: "e1", number: "201", name: "Ali" });
    expect(useStore.getState().actor).toEqual({ type: "extension", id: "e1", number: "201", name: "Ali" });
    useStore.getState().setActor(null);
    expect(useStore.getState().actor).toBeNull();
  });
});
