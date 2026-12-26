// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";

import { renderBanners as render } from "../../src/webview/banners.js";
import { initialState, type WebviewState } from "../../src/webview/state.js";

function state(overrides: Partial<WebviewState> = {}): WebviewState {
  return { ...initialState, ready: true, docVersion: 1, canWrite: true, ...overrides };
}

const renderBanners = (host: HTMLElement, state: WebviewState) => render(host, state, () => "text");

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

  it("says that editing is paused, with a button that copies the draft", () => {
    const host = document.createElement("div");
    renderBanners(host, state({ hostLost: true }));
    const pause = host.querySelector(".quoll-banner");
    expect(pause?.getAttribute("role")).toBe("alert");
    expect(pause?.firstChild?.textContent).toBe(
      "Quoll lost its connection to VS Code, so editing is paused. Text you just typed may not be in the file, so copy your draft first. If extensions restarted, saving the file can then bring this editor back. If it stays paused, close and reopen the file."
    );
    expect([...host.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Copy draft"]);
  });

  it("offers no copy before the first Document", () => {
    const host = document.createElement("div");
    renderBanners(host, state({ ready: false, hostLost: true }));
    expect(host.children.length).toBe(1);
    expect(host.querySelector("button")).toBeNull();
  });

  // A screen reader announces an alert that is inserted, also one that is only moved.
  it("inserts and removes each banner without touching those beside it", () => {
    const host = document.createElement("div");
    document.body.append(host);
    const inserted: string[] = [];
    const flags = { hostLost: false, canStore: true, sendFailure: null as string | null };
    const observer = new MutationObserver(() => {});
    observer.observe(host, { childList: true, subtree: true });
    const change = (over: Partial<typeof flags>) => {
      renderBanners(host, state(Object.assign(flags, over)));
      const records = observer.takeRecords();
      const nodes = (list: "addedNodes" | "removedNodes") =>
        records.flatMap((r) => [...r[list]].map((n) => n.textContent?.slice(0, 16)));
      inserted.push(`+${nodes("addedNodes").join()} -${nodes("removedNodes").join()}`);
    };
    change({ canStore: false });
    change({ hostLost: true });
    change({ sendFailure: internalError });
    expect([...host.children].map((b) => b.textContent?.slice(0, 16))).toEqual([
      "Quoll lost its c",
      "Quoll cannot kee",
      "Cannot send edit",
    ]);
    change({ canStore: true });
    change({ canStore: false });
    change({ hostLost: false });
    change({ sendFailure: null });
    expect(inserted).toEqual([
      "+Quoll cannot kee -",
      "+Quoll lost its c -",
      "+Cannot send edit -",
      "+ -Quoll cannot kee",
      "+Quoll cannot kee -",
      "+ -Quoll lost its c",
      "+ -Cannot send edit",
    ]);
    observer.disconnect();
    host.remove();
  });
});
