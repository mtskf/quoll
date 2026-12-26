// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";

import { renderBanners } from "../../src/webview/banners.js";
import { initialState, type WebviewState } from "../../src/webview/state.js";

function state(overrides: Partial<WebviewState> = {}): WebviewState {
  return { ...initialState, ready: true, docVersion: 1, canWrite: true, ...overrides };
}

const internalError = "Could not send edit to host: transport failed";

describe("renderBanners", () => {
  it("renders nothing when no error state is set", () => {
    const host = document.createElement("div");
    renderBanners(host, state());
    expect(host.children.length).toBe(0);
  });

  it("renders the send-failure banner with role=alert", () => {
    const host = document.createElement("div");
    renderBanners(host, state({ sendFailure: internalError }));
    const banner = host.querySelector(".quoll-banner.error");
    expect(banner).not.toBeNull();
    expect(banner?.getAttribute("role")).toBe("alert");
    expect(banner?.textContent).toContain("Cannot send edit");
    expect(banner?.textContent).toContain("transport failed");
  });

  it("replaces children on each call (no append leakage)", () => {
    const host = document.createElement("div");
    renderBanners(host, state({ sendFailure: internalError }));
    expect(host.children.length).toBe(1);
    renderBanners(host, state({ sendFailure: internalError }));
    expect(host.children.length).toBe(1);
    renderBanners(host, state());
    expect(host.children.length).toBe(0);
  });

  it("says that no recovery copy can be kept, beside a send failure", () => {
    const host = document.createElement("div");
    renderBanners(host, state({ canStore: false, sendFailure: internalError }));
    const storage = host.querySelector(".quoll-banner:not(.error)");
    expect(storage?.getAttribute("role")).toBe("alert");
    expect(storage?.textContent).toBe(
      "Quoll cannot keep a recovery copy here. If extensions restart, recent typing may be lost. Copy unsaved text before closing this window."
    );
    expect(host.children.length).toBe(2);
  });

  it("leaves a standing banner in place, so it is announced once", () => {
    const host = document.createElement("div");
    renderBanners(host, state({ canStore: false }));
    const standing = host.firstElementChild;
    renderBanners(host, state({ canStore: false, editInFlight: true }));
    expect(standing).not.toBeNull();
    expect(host.firstElementChild).toBe(standing);
  });
});
