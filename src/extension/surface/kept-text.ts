// Text that a Quoll page kept because no host confirmed it: where it may be
// handed over, and how the host takes it. Page side: src/webview/kept-text.ts.

import { l10n, type Memento } from "vscode";
import type { KeptText } from "../../shared/protocol.js";
import { getNonce } from "../get-nonce.js";
import { draftNotOpenedMessage } from "./unsaved-draft-rescue.js";

const PLACE_KEY = "quoll.place";

/** The label that limits who may take a page's kept text. All windows of this
 *  computer share the pages' storage, so text of a local file must never go to a
 *  remote machine, nor text of one remote workspace to another. `undefined` when
 *  a remote workspace cannot be told apart: its pages then keep nothing. */
export async function keptTextPlace(
  remoteName: string | undefined,
  state: Pick<Memento, "get" | "update">
): Promise<string | undefined> {
  if (remoteName === undefined) {
    return "local";
  }
  const stored = state.get<string>(PLACE_KEY);
  if (stored !== undefined) {
    return stored;
  }
  const place = getNonce();
  try {
    await state.update(PLACE_KEY, place);
    return place;
  } catch (err) {
    console.error("[quoll] could not store the id of this remote workspace", err);
    return undefined;
  }
}

export interface OpenKeptTextDeps {
  readonly openUntitled: (content: string) => PromiseLike<unknown>;
  readonly showWarning: (message: string) => void;
  readonly showError: (message: string) => void;
}

/** Open the text of a page that ended, and tell the user. False when a text got
 *  no tab: the page then leaves its copy for another page. The text is not
 *  compared with the file: the name comes from a page, and after a move it can
 *  name another file. */
export async function openKeptText(kept: KeptText, deps: OpenKeptTextDeps): Promise<boolean> {
  const { name } = kept;
  if (kept.texts.length === 0) {
    deps.showWarning(l10n.t("Text typed in {0} could not be kept.", name));
    return true;
  }
  // All at once: VS Code may never answer for one text, and the others must not wait.
  const opened = await Promise.all(
    kept.texts.map(async (text) => {
      try {
        await deps.openUntitled(text);
        return true;
      } catch (err) {
        // Never the text: VS Code stores this log.
        console.error("[quoll] could not open kept text", err, { length: text.length });
        return false;
      }
    })
  );
  if (opened.includes(false)) {
    deps.showError(draftNotOpenedMessage(name));
    return false;
  }
  deps.showWarning(keptCopyText(name, kept.texts.length === 1, kept.complete));
  return true;
}

/** Whole sentences per case, because a translation cannot join parts. */
function keptCopyText(name: string, single: boolean, complete: boolean): string {
  if (single) {
    return complete
      ? l10n.t(
          "Quoll could not confirm that text typed in {0} reached the file, so it kept a copy. It is in an untitled tab, named after its first line.",
          name
        )
      : l10n.t(
          "Quoll could not confirm that text typed in {0} reached the file, so it kept a copy. It is in an untitled tab, named after its first line. The last typing in {0} may be missing.",
          name
        );
  }
  return complete
    ? l10n.t(
        "Quoll could not confirm that text typed in {0} reached the file, so it kept a copy. They are in untitled tabs, named after their first lines.",
        name
      )
    : l10n.t(
        "Quoll could not confirm that text typed in {0} reached the file, so it kept a copy. They are in untitled tabs, named after their first lines. The last typing in {0} may be missing.",
        name
      );
}
