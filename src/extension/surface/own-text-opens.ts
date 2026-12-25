// Marks the text tabs Quoll opens itself, so the surface-restore watcher does
// not take them for the user opening the file again. Every place that opens a
// `.md` as text while a Quoll tab for it may sit in the same group must open it
// through `openOwnText`.
//
// The mark is held until the open settles. That covers the tab event: VS Code
// sends the tab change before the result of the open that caused it, and the
// extension host handles messages in order.

import { cancelReturnToQuoll } from "./quoll-return.js";

const opening = new Map<string, number>();

/** Run `open`, marking text tabs of `uriKey` (a `Uri.toString()`) that appear
 *  meanwhile as opened by Quoll. Overlapping opens of one file are counted. Ends a
 *  running return to the Quoll tab first: this open is newer, and may reuse the
 *  very tab that return would close. */
export async function openOwnText<T>(uriKey: string, open: () => Thenable<T>): Promise<T> {
  cancelReturnToQuoll(uriKey);
  opening.set(uriKey, (opening.get(uriKey) ?? 0) + 1);
  try {
    return await open();
  } finally {
    const left = (opening.get(uriKey) ?? 1) - 1;
    if (left > 0) {
      opening.set(uriKey, left);
    } else {
      opening.delete(uriKey);
    }
  }
}

/** True while Quoll itself is opening `uriKey` as text. */
export function isOwnTextOpen(uriKey: string): boolean {
  return opening.has(uriKey);
}
