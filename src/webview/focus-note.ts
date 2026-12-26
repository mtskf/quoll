// Hands the keyboard focus from a page to the one that replaces it. The host cannot
// see which of its pages has the focus, and a page that ends cannot tell a dead host.
// So the page leaves its name in `sessionStorage`, which only pages of this window
// share.

import { attempt } from "./kept-text.js";

const FOCUS_KEY = "quoll.focus";

/** The page `name` is ending: note whether it had the focus. */
export function noteFocusAtEnd(name: string): void {
  if (document.hasFocus()) {
    attempt("note the focus", () => window.sessionStorage.setItem(FOCUS_KEY, name));
  } else {
    takeFocusNote(name);
  }
}

/** Remove the note of `name`, if there is one, and say so. */
export function takeFocusNote(name: string): boolean {
  return (
    attempt("read the focus note", () => {
      const noted = window.sessionStorage.getItem(FOCUS_KEY) === name;
      if (noted) {
        window.sessionStorage.removeItem(FOCUS_KEY);
      }
      return noted;
    }) ?? false
  );
}
