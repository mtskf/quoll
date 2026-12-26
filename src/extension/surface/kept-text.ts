// Text that a Quoll page kept because no host confirmed it: where it may be
// handed over, and how the host takes it. Page side: src/webview/kept-text.ts.

import type { Memento } from "vscode";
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

/** A path for a message. VS Code turns `[a](command:b)` in a message into a link. */
export const plainName = (path: string): string => path.replace(/[[\]\r\n\u2028\u2029]/g, " ");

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
  const name = plainName(kept.name);
  if (kept.texts.length === 0) {
    deps.showWarning(`Text typed in ${name} could not be kept.`);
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
  const where =
    kept.texts.length === 1
      ? "It is in an untitled tab, named after its first line."
      : "They are in untitled tabs, named after their first lines.";
  const missing = kept.complete ? "" : ` The last typing in ${name} may be missing.`;
  deps.showWarning(
    `Quoll could not confirm that text typed in ${name} reached the file, so it kept a copy. ${where}${missing}`
  );
  return true;
}
