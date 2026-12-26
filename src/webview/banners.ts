// Render the banners from reducer state: no recovery copy, send failure.

import type { WebviewState } from "./state.js";

export function renderBanners(host: HTMLElement, state: WebviewState): void {
  const children: HTMLElement[] = [];
  if (!state.canStore) {
    children.push(storageBanner());
  }
  if (state.sendFailure !== null) {
    children.push(sendFailureBanner(state.sendFailure));
  }
  // The state also changes with each Edit. A standing banner stays the same
  // element, or a screen reader would announce it each time.
  const unchanged =
    children.length === host.children.length &&
    children.every((child, i) => child.isEqualNode(host.children[i]));
  if (!unchanged) {
    host.replaceChildren(...children);
  }
}

function storageBanner(): HTMLElement {
  const div = document.createElement("div");
  div.className = "quoll-banner";
  div.setAttribute("role", "alert");
  div.textContent =
    "Quoll cannot keep a recovery copy here. If extensions restart, recent typing may be lost. Copy unsaved text before closing this window.";
  return div;
}

function sendFailureBanner(message: string): HTMLElement {
  const div = document.createElement("div");
  div.className = "quoll-banner error";
  div.setAttribute("role", "alert");
  div.textContent = `Cannot send edit: ${message}`;
  return div;
}
