// Render the banners from reducer state: lost host, no recovery copy, send failure.

import { createCopyDraftButton } from "./copy-draft-button.js";
import { t } from "./l10n.js";
import type { WebviewState } from "./state.js";

/** `currentText`: what Copy draft copies. */
export function renderBanners(
  host: HTMLElement,
  state: WebviewState,
  currentText: () => string
): void {
  const wanted: HTMLElement[] = [];
  if (state.hostLost) {
    wanted.push(pauseBanner(state.ready ? currentText : null));
  }
  if (!state.canStore) {
    wanted.push(storageBanner());
  }
  if (state.sendFailure !== null) {
    wanted.push(sendFailureBanner(state.sendFailure));
  }
  // The state also changes with each Edit, and banners come and go one by one. A
  // standing banner, known by its text, stays the same element in the same place,
  // or a screen reader would announce it again.
  const standing = [...host.children];
  const text = (banner: Element) => banner.firstChild?.textContent;
  const banners: Element[] = wanted.map(
    (banner) => standing.find((s) => text(s) === text(banner)) ?? banner
  );
  for (const banner of standing) {
    if (!banners.includes(banner)) {
      banner.remove();
    }
  }
  banners.forEach((banner, i) => {
    if (host.children[i] !== banner) {
      host.insertBefore(banner, host.children[i] ?? null);
    }
  });
}

function alertBanner(text: string): HTMLElement {
  const div = document.createElement("div");
  div.className = "quoll-banner";
  div.setAttribute("role", "alert");
  div.textContent = text;
  return div;
}

function pauseBanner(currentText: (() => string) | null): HTMLElement {
  const div = alertBanner(
    t(
      "Quoll lost its connection to VS Code, so editing is paused. Text you just typed may not be in the file, so copy your draft first. If extensions restarted, saving the file can then bring this editor back. If it stays paused, close and reopen the file."
    )
  );
  if (currentText !== null) {
    // Else "Copied" would make a screen reader read the whole alert again.
    div.setAttribute("aria-atomic", "false");
    div.append(createCopyDraftButton(currentText).element);
  }
  return div;
}

function storageBanner(): HTMLElement {
  return alertBanner(
    t(
      "Quoll cannot keep a recovery copy here. If extensions restart, recent typing may be lost. Copy unsaved text before closing this window."
    )
  );
}

function sendFailureBanner(message: string): HTMLElement {
  const div = alertBanner(t("Cannot send edit: {0}", message));
  div.classList.add("error");
  return div;
}
