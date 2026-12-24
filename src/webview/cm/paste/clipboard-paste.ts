import { isolateHistory } from "@codemirror/commands";
import { EditorSelection, type EditorState, Prec } from "@codemirror/state";
import { EditorView } from "@codemirror/view";

import type { WebviewToHost } from "../../../shared/protocol.js";
import {
  createImageFileTransport,
  filesFromTransfer,
  imageFileDrop,
} from "../image/image-paste.js";
import { decideTablePaste } from "./html-table-paste.js";
import { decideListPaste } from "./list-reindent.js";
import { createPasteOperationCoordinator, type PasteDecision } from "./paste-operation.js";
import { decideRichPaste } from "./rich-html-paste.js";
import { decideUrlPaste } from "./url-link-paste.js";

// Capture each clipboard flavour and File once, before the DOM event returns.
// Exported for tests.
export function snapshotClipboard(data: DataTransfer | null) {
  const types = Array.from(data?.types ?? []);
  const flavour = (type: string) => ({
    present: types.includes(type),
    value: data?.getData(type) ?? "",
  });
  return {
    plain: flavour("text/plain"),
    html: flavour("text/html"),
    uri: flavour("text/uri-list"),
    files: filesFromTransfer(data),
  };
}

/** First applicable representation owns its complete replacement range. */
function decideClipboardPaste(
  snapshot: ReturnType<typeof snapshotClipboard>,
  state: EditorState
): PasteDecision | null {
  const table = decideTablePaste(state, snapshot.html.value);
  if (table) {
    return table;
  }
  const url = decideUrlPaste(state, snapshot.plain.value);
  if (url) {
    return url;
  }
  const list = decideListPaste(state, snapshot.plain.value);
  if (list) {
    return list;
  }
  const rich = decideRichPaste(
    state,
    snapshot.html.value,
    snapshot.plain.value || snapshot.uri.value,
    snapshot.files.length > 0
  );
  if (rich?.emittedMarkdownSyntax) {
    return rich;
  }
  if (rich) {
    const text = snapshot.plain.value || snapshot.uri.value;
    return text ? { from: rich.from, to: rich.to, render: () => text } : rich;
  }
  return null;
}

/** Insert `text` at every range as one undo step. Like CodeMirror's own paste, hand out
 *  one line per range when the counts match, and the whole text to each otherwise.
 *  False when there is nothing to insert or a transaction filter (such as collapsed
 *  frontmatter) changed the edit; the document is then untouched. */
function insertAtEachRange(view: EditorView, text: string): boolean {
  const { state } = view;
  const insert = state.toText(text);
  if (!insert.length) {
    return false;
  }
  const byLine = insert.lines === state.selection.ranges.length;
  let line = 1;
  const edit = state.changeByRange(({ from, to }) => {
    const piece = byLine ? state.toText(insert.line(line++).text) : insert;
    return {
      changes: { from, to, insert: piece },
      range: EditorSelection.cursor(from + piece.length),
    };
  });
  const tr = state.update(edit, {
    userEvent: "input.paste",
    scrollIntoView: true,
    annotations: isolateHistory.of("full"),
  });
  // Replacing text with the same text hides a veto from the document comparison, so
  // compare emptiness too. The edit itself is empty when bare carets get empty lines.
  if (tr.changes.empty !== edit.changes.empty || !tr.newDoc.eq(edit.changes.apply(state.doc))) {
    return false;
  }
  view.dispatch(tr);
  return true;
}

/** Single clipboard owner; File drops share its coordinator and transport. */
export function createClipboardPaste(options: {
  canWrite: () => boolean;
  post: (message: WebviewToHost) => void;
  onFailure: () => void;
  onUnlinkedPath?: (path: string) => void;
}) {
  const reportUnlinked =
    options.onUnlinkedPath ??
    ((relativePath: string) => {
      console.warn("[quoll] pasted image written but not linked", { relativePath });
    });
  const transport = createImageFileTransport({ post: options.post });
  let capturedFiles: readonly File[] = [];
  const writable = (view: EditorView) => options.canWrite() && !view.state.readOnly;
  function pasteAtEachRange(view: EditorView, text: string) {
    try {
      if (!insertAtEachRange(view, text)) {
        options.onFailure();
      }
    } catch (err) {
      console.error("[quoll] multi-cursor paste failed", { err });
      options.onFailure();
    }
  }
  const coordinator = createPasteOperationCoordinator({
    canWrite: options.canWrite,
    onFailure: options.onFailure,
    onUnlinkedPath: reportUnlinked,
    startResources: (id) =>
      transport.start(capturedFiles, (slot, path) => coordinator.settle(id, slot, path)),
    onReady: (id): void => {
      coordinator.complete(id);
    },
  });
  return {
    extension: [
      coordinator.extension,
      imageFileDrop({
        canWrite: options.canWrite,
        capture(view, files, from) {
          capturedFiles = files;
          coordinator.capture(view, { from, to: from, render: () => "" }, files.length);
          capturedFiles = [];
        },
      }),
      Prec.high(
        EditorView.domEventHandlers({
          paste(event, view) {
            // Before delegating: CodeMirror's own paste checks readOnly but not canWrite.
            if (!writable(view)) {
              event.preventDefault();
              return true;
            }
            const snapshot = snapshotClipboard(event.clipboardData);
            const text = snapshot.plain.value || snapshot.uri.value;
            const { ranges, main } = view.state.selection;
            const multiRange = ranges.length > 1 && !snapshot.files.length;
            // Several ranges are never converted, so text alone at bare carets is
            // CodeMirror's paste, which also knows its own whole-line copies.
            const textAtCarets =
              multiRange && !snapshot.html.value && ranges.every((range) => range.empty);
            const decided = textAtCarets ? null : decideClipboardPaste(snapshot, view.state);
            if (!snapshot.files.length && text && !decided) {
              return false;
            }
            event.preventDefault();
            if (!snapshot.files.length && !text && !decided) {
              options.onFailure();
              return true;
            }
            // A decision and the coordinator hold one range, so several cursors get the
            // text unconverted. Files need the coordinator, so they stay on the main one.
            if (multiRange) {
              pasteAtEachRange(view, text);
              return true;
            }
            const { from, to } = main;
            const decision: PasteDecision = decided ?? { from, to, render: () => text };
            capturedFiles = snapshot.files;
            coordinator.capture(view, decision, snapshot.files.length);
            capturedFiles = [];
            return true;
          },
        })
      ),
    ],
    pastePlain(view: EditorView, text: string) {
      if (!view.hasFocus) {
        return;
      }
      if (view.state.selection.ranges.length > 1) {
        if (writable(view)) {
          pasteAtEachRange(view, text);
        }
        return;
      }
      const { from, to } = view.state.selection.main;
      coordinator.capture(view, { from, to, render: () => text }, 0);
    },
    resolve(requestId: string, path: string | null) {
      if (!transport.resolve(requestId, path) && path !== null) {
        reportUnlinked(path);
      }
    },
    dispose: coordinator.dispose,
  };
}
