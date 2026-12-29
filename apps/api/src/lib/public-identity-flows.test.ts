import { afterEach, describe, expect, it, vi } from "vitest";

const defaults = {
  publicHost: "localhost",
  publicUrl: "https://localhost",
  sipDomain: "localhost",
  sipWssUrl: "wss://localhost/asterisk-ws",
};
const config = vi.hoisted(() => ({ publicHost: "", publicUrl: "", sipDomain: "", sipWssUrl: "" }));
vi.mock("../config.js", () => ({ config }));
Object.assign(config, defaults);

const { adoptPublicIdentityFromHost, browserWebsocketUrl, clientIsHttps, isInternalHost } = await import(
  "./public-identity.js"
);

afterEach(() => {
  Object.assign(config, defaults);
});

describe("adoptPublicIdentityFromHost", () => {
  it("adopts the browser host on a localhost-default install", () => {
    adoptPublicIdentityFromHost("pbx.example.com:8443");
    expect(config).toEqual({
      publicHost: "pbx.example.com",
      publicUrl: "https://pbx.example.com",
      sipDomain: "pbx.example.com",
      sipWssUrl: "wss://pbx.example.com/asterisk-ws",
    });
  });

  it("treats a localhost PUBLIC_URL with a port as a placeholder too", () => {
    config.publicUrl = "http://localhost:3000/";
    adoptPublicIdentityFromHost("pbx.example.com");
    expect(config.publicUrl).toBe("https://pbx.example.com");
    config.publicHost = "localhost";
    config.publicUrl = "https://[::1]:8443";
    adoptPublicIdentityFromHost("pbx2.example.com");
    expect(config.publicUrl).toBe("https://pbx2.example.com");
  });

  it("keeps operator-set values it should not overwrite", () => {
    config.publicUrl = "https://panel.example.com";
    config.sipDomain = "localhost";
    config.sipWssUrl = "wss://ws.example.com/asterisk-ws";
    adoptPublicIdentityFromHost("pbx.example.com");
    expect(config.publicUrl).toBe("https://panel.example.com");
    expect(config.sipWssUrl).toBe("wss://ws.example.com/asterisk-ws");
    expect(config.sipDomain).toBe("pbx.example.com");
  });

  it("replaces an empty or 127.0.0.1 WSS URL", () => {
    config.sipWssUrl = "";
    adoptPublicIdentityFromHost("a.example.com");
    expect(config.sipWssUrl).toBe("wss://a.example.com/asterisk-ws");
    Object.assign(config, defaults, { sipWssUrl: "wss://127.0.0.1/asterisk-ws" });
    adoptPublicIdentityFromHost("b.example.com");
    expect(config.sipWssUrl).toBe("wss://b.example.com/asterisk-ws");
  });

  it("does nothing once both the public host and SIP domain are real", () => {
    config.publicHost = "set.example.com";
    config.sipDomain = "set.example.com";
    adoptPublicIdentityFromHost("other.example.com");
    expect(config.publicHost).toBe("set.example.com");
  });

  it("a configured PUBLIC_HOST is never replaced by a request Host header", () => {
    config.publicHost = "set.example.com";
    adoptPublicIdentityFromHost("attacker.example.net");
    expect(config.publicHost).toBe("set.example.com");
    // Only the missing pieces are derived, from the configured host.
    expect(config.sipDomain).toBe("set.example.com");
    expect(config.publicUrl).toBe("https://set.example.com");
    expect(config.sipWssUrl).toBe("wss://set.example.com/asterisk-ws");
  });

  it("keeps a real SIP domain while adopting the host", () => {
    Object.assign(config, defaults, { sipDomain: "sip.example.org" });
    adoptPublicIdentityFromHost("third.example.com");
    expect(config.sipDomain).toBe("sip.example.org");
    expect(config.publicHost).toBe("third.example.com");
  });

  it("ignores internal, empty and container hosts", () => {
    for (const h of [undefined, "", "  ", "172.27.0.3:3000", "api", "[::1]:3000", "10.0.0.5", "127.0.0.1"]) {
      adoptPublicIdentityFromHost(h);
      expect(config.publicHost).toBe("localhost");
    }
  });

  it("uses the first X-Forwarded-Host entry", () => {
    adoptPublicIdentityFromHost(" pbx.example.com , proxy.internal");
    expect(config.publicHost).toBe("pbx.example.com");
  });
});

describe("isInternalHost", () => {
  it("classifies container, CGNAT, private and bare hostnames as internal", () => {
    expect(isInternalHost("100.64.0.1")).toBe(true);
    expect(isInternalHost("100.127.255.1")).toBe(true);
    expect(isInternalHost("169.254.1.1")).toBe(true);
    expect(isInternalHost("0.0.0.0")).toBe(true);
    expect(isInternalHost("fe80::1")).toBe(true);
    expect(isInternalHost("postgres")).toBe(true);
    expect(isInternalHost("100.128.0.1")).toBe(false);
    expect(isInternalHost("172.32.0.1")).toBe(false);
    expect(isInternalHost("8.8.8.8")).toBe(false);
    expect(isInternalHost("pbx.example.com")).toBe(false);
  });
});

describe("clientIsHttps", () => {
  it("honours the first X-Forwarded-Proto value, array or comma list", () => {
    expect(clientIsHttps({ "x-forwarded-proto": ["https", "http"] }, "http")).toBe(true);
    expect(clientIsHttps({ "x-forwarded-proto": "HTTP, https" }, "https")).toBe(false);
    expect(clientIsHttps({ "x-forwarded-proto": "wss" }, "https")).toBe(true);
    expect(clientIsHttps({}, "http")).toBe(false);
  });
});

describe("browserWebsocketUrl", () => {
  it("HTTP pages stay on ws:// of the page host", () => {
    expect(browserWebsocketUrl("pbx:8080", false, "wss://x/asterisk-ws")).toBe("ws://pbx:8080/asterisk-ws");
    expect(browserWebsocketUrl("", false, "wss://x/asterisk-ws")).toBe("wss://x/asterisk-ws");
  });

  it("HTTPS pages prefer a real configured URL, else the page host", () => {
    expect(browserWebsocketUrl("pbx", true, "wss://ws.example.com/asterisk-ws")).toBe(
      "wss://ws.example.com/asterisk-ws",
    );
    expect(browserWebsocketUrl("pbx", true, "wss://localhost/asterisk-ws")).toBe("wss://pbx/asterisk-ws");
    expect(browserWebsocketUrl("pbx", true, "wss://127.0.0.1/asterisk-ws")).toBe("wss://pbx/asterisk-ws");
    expect(browserWebsocketUrl("", true, "")).toBe("");
    expect(browserWebsocketUrl("", true, "wss://localhost/x")).toBe("wss://localhost/x");
  });
});
