import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { leftInset, NodeIcon, rightInset, shapeFor, shapePadding, shapePaths, type ShapeKind } from "./nodeShapes";

const KINDS: ShapeKind[] = [
  "pill",
  "octagon",
  "bubble",
  "input",
  "folder",
  "hexagon",
  "parallelogram",
  "tag",
  "leaf",
  "subroutine",
  "arrow",
  "stack",
  "envelope",
  "delay",
];

const TYPES = [
  "start",
  "hangup",
  "announce",
  "tts",
  "menu",
  "get_key",
  "directory",
  "condition",
  "time_condition",
  "api",
  "set_var",
  "wait",
  "language",
  "subflow",
  "transfer",
  "queue",
  "voicemail",
];

describe("shapeFor", () => {
  it("gives each node type its flowchart silhouette", () => {
    expect(shapeFor("start")).toBe("pill");
    expect(shapeFor("hangup")).toBe("octagon");
    expect(shapeFor("announce")).toBe("bubble");
    expect(shapeFor("menu")).toBe("input");
    expect(shapeFor("condition")).toBe("hexagon");
    expect(shapeFor("api")).toBe("parallelogram");
    expect(shapeFor("wait")).toBe("delay");
    expect(shapeFor("queue")).toBe("stack");
    expect(shapeFor("voicemail")).toBe("envelope");
    expect(shapeFor("unknown")).toBe("leaf");
  });
});

describe("shapePadding", () => {
  it("pads the side each silhouette eats into", () => {
    expect(shapePadding("bubble")).toEqual({ top: 0, right: 0, bottom: 8, left: 0 });
    expect(shapePadding("input")).toEqual({ top: 7, right: 0, bottom: 0, left: 0 });
    expect(shapePadding("folder").top).toBe(6);
    expect(shapePadding("hexagon")).toEqual({ top: 0, right: 14, bottom: 0, left: 14 });
    expect(shapePadding("parallelogram")).toEqual({ top: 0, right: 12, bottom: 0, left: 12 });
    expect(shapePadding("tag").right).toBe(14);
    expect(shapePadding("subroutine")).toEqual({ top: 0, right: 8, bottom: 0, left: 8 });
    expect(shapePadding("arrow")).toEqual({ top: 0, right: 14, bottom: 0, left: 10 });
    expect(shapePadding("stack")).toEqual({ top: 12, right: 12, bottom: 0, left: 0 });
    expect(shapePadding("envelope").top).toBe(6);
    expect(shapePadding("pill")).toEqual({ top: 0, right: 8, bottom: 0, left: 8 });
    expect(shapePadding("delay").right).toBe(14);
    expect(shapePadding("leaf")).toEqual({ top: 0, right: 0, bottom: 0, left: 0 });
    expect(shapePadding("octagon")).toEqual({ top: 0, right: 0, bottom: 0, left: 0 });
  });
});

describe("rightInset / leftInset", () => {
  it("follows pointed outlines so exits sit on the edge", () => {
    expect(rightInset("hexagon", 0.5, 60)).toBe(0);
    expect(rightInset("hexagon", 0, 60)).toBe(14);
    expect(rightInset("arrow", 1, 60)).toBe(14);
    expect(rightInset("tag", 0.25, 60)).toBe(7);
    expect(rightInset("parallelogram", 0.5, 60)).toBe(6);
    expect(rightInset("leaf", 0.3, 60)).toBe(0);
  });

  it("is flat along the straight part of a pill and curves at its ends", () => {
    // h=100 → r=22, straight segment |dy| <= 28.
    expect(rightInset("pill", 0.5, 100)).toBe(0);
    expect(rightInset("pill", 0.3, 100)).toBe(0);
    const nearTop = rightInset("pill", 0.05, 100);
    expect(nearTop).toBeGreaterThan(0);
    expect(nearTop).toBeLessThanOrEqual(22);
    // Past the cap the square root is clamped rather than NaN.
    expect(rightInset("pill", -0.5, 100)).toBe(22);
  });

  it("insets the target handle on slanted shapes only", () => {
    expect(leftInset("parallelogram")).toBe(6);
    expect(leftInset("arrow")).toBe(10);
    expect(leftInset("pill")).toBe(0);
  });
});

describe("shapePaths", () => {
  it("builds a closed SVG body for every silhouette", () => {
    for (const k of KINDS) {
      const p = shapePaths(k, 180, 60);
      expect(p.body.startsWith("M")).toBe(true);
      expect(p.body.trim().endsWith("Z")).toBe(true);
      expect(p.body).not.toContain("NaN");
    }
  });

  it("adds decoration where the shape needs it", () => {
    expect(shapePaths("folder", 180, 60).detail).toBeDefined();
    expect(shapePaths("tag", 180, 60).detail).toContain("a2.5");
    expect(shapePaths("subroutine", 180, 60).detail).toContain("V59");
    expect(shapePaths("envelope", 180, 60).detail).toContain("L90");
    expect(shapePaths("stack", 180, 60).back).toHaveLength(2);
    expect(shapePaths("hexagon", 180, 60).detail).toBeUndefined();
  });

  it("keeps the rounded-rect radius inside a tiny box", () => {
    // 6x6 box: radius clamped to half the inner size, never negative.
    expect(shapePaths("pill", 6, 6).body).toBe("M3,1 H3 Q5,1 5,3 V3 Q5,5 3,5 H3 Q1,5 1,3 V3 Q1,1 3,1 Z");
  });
});

describe("NodeIcon", () => {
  it("renders a distinct icon for every node type", () => {
    const markup = new Set<string>();
    for (const t of TYPES) {
      const { container, unmount } = render(<NodeIcon type={t} size={16} />);
      const svg = container.querySelector("svg.fi");
      expect(svg).not.toBeNull();
      expect(svg).toHaveAttribute("width", "16");
      markup.add(svg!.innerHTML);
      unmount();
    }
    expect(markup.size).toBe(TYPES.length);
  });

  it("falls back to a plain circle at the default size", () => {
    const { container } = render(<NodeIcon type="mystery" />);
    const svg = container.querySelector("svg")!;
    expect(svg).toHaveAttribute("width", "20");
    expect(svg.querySelectorAll("circle")).toHaveLength(1);
  });
});
