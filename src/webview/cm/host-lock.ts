// Host lock: on while the page's host is lost (`WebviewState.hostLost`), so that
// nobody types into a page that nothing will save.
//
// Drops user doc changes only (the editor's dispatchTransactions); selection moves
// and host reseeds still apply. Apart from `switchLock`, because releasing a
// switch must not release this one. Not the document's `canWrite`: edit-sync drops
// text still in its debounce when that flips. `EditorView.editable` stays on, so
// caret, find and copy keep working.

import { EditorState, Prec, StateEffect, StateField } from "@codemirror/state";

export const setHostLock = StateEffect.define<boolean>();

export const hostLock = StateField.define<boolean>({
  create: () => false,
  update(locked, transaction) {
    for (const effect of transaction.effects) {
      if (effect.is(setHostLock)) {
        locked = effect.value;
      }
    }
    return locked;
  },
  // Nothing while unlocked: `readOnly` takes the first value it is given, so a
  // `false` from here would make a read-only document editable.
  provide: (field) =>
    Prec.highest(
      EditorState.readOnly.computeN([field], (state) => (state.field(field) ? [true] : []))
    ),
});
