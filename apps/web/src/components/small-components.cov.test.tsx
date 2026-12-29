import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";

const { phoneState } = vi.hoisted(() => ({ phoneState: { current: {} as Record<string, unknown> } }));
vi.mock("../lib/phone-context", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/phone-context")>();
  return { ...actual, usePhone: () => phoneState.current };
});
vi.mock("react-i18next", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-i18next")>();
  return { ...actual, useTranslation: () => ({ t: (k: string) => k, i18n: { language: "en" } }) };
});

import { CallPulse, Spinner } from "./motion";
import { ProductSiteLink } from "./AppBrand";
import { MiniPhone } from "./MiniPhone";

describe("motion", () => {
  it("exposes a labelled spinner as an image and hides an unlabelled one", () => {
    const { container } = render(
      <>
        <Spinner label="Loading calls" size={16} />
        <Spinner />
      </>,
    );
    const labelled = screen.getByRole("img", { name: "Loading calls" });
    expect(labelled).not.toHaveAttribute("aria-hidden");
    expect(labelled).toHaveAttribute("width", "16");
    const [, bare] = container.querySelectorAll("svg");
    expect(bare).toHaveAttribute("aria-hidden", "true");
    expect(bare).not.toHaveAttribute("role");
    expect(bare).toHaveAttribute("width", "28");
  });

  it("draws nothing for an idle call", () => {
    const { container } = render(<CallPulse phase="idle" label="101" />);
    expect(container).toBeEmptyDOMElement();
  });
});

describe("ProductSiteLink", () => {
  it("adds an extra class next to the base one", () => {
    render(<ProductSiteLink className="footer-link" />);
    const link = screen.getByRole("link", { name: "www.monosip.com" });
    expect(link).toHaveClass("product-site", "footer-link");
    expect(link).toHaveAttribute("href", "https://www.monosip.com");
  });
});

describe("MiniPhone", () => {
  it("shows a registered idle phone with the ok tone and an open-phone link", () => {
    phoneState.current = {
      phone: { hangup: vi.fn(), answer: vi.fn(), setMute: vi.fn() },
      status: "registered",
      callPhase: "idle",
      inCall: false,
      callSeconds: 0,
      peer: "",
      muted: false,
      setMuted: vi.fn(),
    };
    render(
      <MemoryRouter>
        <MiniPhone />
      </MemoryRouter>,
    );
    const section = screen.getByRole("region", { name: "portal.miniPhone" });
    expect(section).toHaveClass("mini-phone", "is-ok");
    expect(section).toHaveAttribute("aria-live", "polite");
    expect(section).toHaveTextContent("portal.registered");
    expect(screen.getByRole("link", { name: "portal.openPhone" })).toHaveAttribute("href", "/");
    expect(screen.queryByRole("button")).toBeNull();
  });
});
