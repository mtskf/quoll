// The canonical CM document's seed path: how raw host Markdown becomes a
// CodeMirror line model, and how that model is serialised back to the host's
// bytes. Pure (@codemirror/state only, no DOM), so the split/serialize pair is
// the SINGLE source of truth shared by editor.ts#applyDocument and the
// round-trip parity gate (test/markdown/round-trip.test.ts) — the two cannot
// drift. The EOL itself is not derived here: it arrives on the wire.

import { Facet, Text } from "@codemirror/state";
// Type-only: the module stays `@codemirror/state`-only at runtime.
import type { DocumentEol } from "../../shared/protocol.js";

/** A document's on-disk line ending, as the host puts it on the wire
 *  (`DocumentMessage.eol`). The webview never infers it from content: a
 *  document with no line break carries no evidence of its EOL. A lone `\r` is
 *  not a supported input — see {@link splitToCmText}. */
export type { DocumentEol };

/** The document's line ending, carried IN the editor state.
 *
 *  ⚠️ Why in the state, and not in a variable beside the view: the document and
 *  its EOL must advance together. `view.dispatch` installs the new
 *  `EditorState` first (@codemirror/view's `ViewState.update` assigns
 *  `this.state = update.state` as its first statement) and only THEN runs the
 *  DOM phase, where an unwrapped widget `toDOM` can throw. So a cache written
 *  after `dispatch(...)` returns can be skipped while the document has already
 *  moved. A Compartment reconfigure is folded into the state that same
 *  installation commits, so there is no in-between. With a stale EOL the text
 *  stays safe (the ack fold and the host compare it with line endings ignored,
 *  and the host writes its own EOL), but every Edit carries the wrong line
 *  endings, the size limits count the wrong length, and a host echo of a
 *  multi-line document no longer matches byte for byte, so it can be diffed for
 *  nothing.
 *
 *  ⚠️ This is deliberately NOT `EditorState.lineSeparator`. That facet does two
 *  jobs at once: it renders `sliceDoc()` / clipboard output, AND it replaces the
 *  splitter applied to every STRING insert (`insert.split(lineSep ||
 *  DefaultSplit)`). CodeMirror's default `DefaultSplit` is `/\r\n?|\n/` and
 *  handles every ending; PROVIDING the facet downgrades it to a literal split,
 *  so a bare `\n` in a CRLF document — or a `\r\n` in an LF one — survives
 *  inside a line's text and `doc.lines` never advances. That broke six Quoll
 *  insert paths plus CodeMirror's own `state.toText` / `DOMReader`,
 *  `copyLineUp/Down`, `search` replace and `lang-markdown`'s list continuation.
 *  Corrupt and correct documents share a `length` and a `toString()` — only
 *  `Text.eq` differs — which is why it went unnoticed. Not providing the facet
 *  keeps CodeMirror's own splitter and makes that corruption unreachable rather
 *  than avoided.
 *
 *  `combine` takes the last provider (the `quollTableLinkOpen` idiom) and
 *  defaults to LF, which is also right for an empty document. */
export const quollDocumentEol = Facet.define<DocumentEol, DocumentEol>({
  combine: (values) => (values.length > 0 ? values[values.length - 1] : "\n"),
});

/** Render a CM document as the HOST's bytes: LF interior → the document's own
 *  EOL. Deliberately PURE — the EOL is an argument, not a state read — so the
 *  round-trip parity gate can use it with no `EditorState` at all. Callers
 *  inside the editor go through {@link createDocumentSerializer} and pass
 *  `state.facet(quollDocumentEol)`. Exported for tests. */
export function serializeDocument(doc: Text, eol: DocumentEol): string {
  return doc.sliceString(0, doc.length, eol);
}

/** {@link serializeDocument} that keeps its last result. One edit cycle asks for
 *  the same document's bytes several times (post, buffer, ack comparison), and
 *  each render costs time proportional to the document.
 *
 *  The key is the `Text` itself, compared by identity: a `Text` is immutable, so
 *  the same object always renders the same bytes. The EOL is the other half of
 *  the key because an EOL-only change can leave the document object as it is.
 *  One slot is enough — callers read the live document, which only moves on. */
export function createDocumentSerializer(): typeof serializeDocument {
  let last: { doc: Text; eol: DocumentEol; text: string } | null = null;
  return (doc, eol) => {
    if (last === null || last.doc !== doc || last.eol !== eol) {
      last = { doc, eol, text: serializeDocument(doc, eol) };
    }
    return last.text;
  };
}

/** Split `rawText` into the clean CodeMirror `Text` line model the editor
 *  seeds. The split on /\r\n?|\n/ strips a CRLF's `\r`, so the resulting
 *  `Text`'s length is the LF-internal UTF-16 code-unit count — which is exactly
 *  what CM selection positions are measured in. The CM interior is LF-only by
 *  construction; the document's own EOL lives in {@link quollDocumentEol} and is
 *  applied outward by {@link serializeDocument}. */
export function splitToCmText(rawText: string): Text {
  return Text.of(rawText.split(/\r\n?|\n/));
}

/** Compute the minimal single-span change that rewrites `oldDoc` (the live CM
 *  document) into `newDoc` (the host snapshot, already LF-normalised via
 *  {@link splitToCmText}). BOTH operands are CM `Text`, so the offsets are in
 *  CodeMirror's LF-internal coordinate space (`doc.length`) — the caller MUST
 *  pass `view.state.doc`, NOT `view.state.sliceDoc()`. `sliceDoc()` renders with
 *  the document's EOL when one is applied, which would inflate the offsets and
 *  could push `to` past `doc.length` (a `RangeError` on dispatch, or a silently
 *  shifted insert); `Text.toString()` always joins with `\n`. (Today
 *  `sliceDoc()` also renders LF, because `EditorState.lineSeparator` is never
 *  provided — but the rule is about which COORDINATE SPACE the operands are in,
 *  so it holds regardless.)
 *
 *  Trimming the common prefix + suffix is what keeps an external reseed from
 *  springing every fold open: `applyDocument`'s reseed used a wholesale
 *  `{from: 0, to: doc.length}` replace, and CodeMirror maps ALL `foldState`
 *  ranges through that delete — a whole-doc delete drops them, so any external
 *  touch unfolds the document. A minimal span only maps away ranges that overlap
 *  the actual edit; everything outside survives.
 *
 *  The result is content-exact regardless of surrogate boundaries: the applied
 *  doc is `oldStr[0..from) + insert + oldStr[to..)`, and by construction the two
 *  outer slices equal `newDoc`'s prefix/suffix and `insert` is
 *  `newDoc.slice(from, newLen - suffix)`, so the concatenation reassembles
 *  `newDoc` even if `from`/`to` fall inside a surrogate pair. No surrogate
 *  special-casing is required. `insert` is a sub-`Text` (no re-split). The change
 *  is empty (`from === to`, `insert.length === 0`) iff the two docs are
 *  content-identical.
 *
 *  Memory: the prefix/suffix runs are scanned chunk-by-chunk over the two `Text`
 *  trees via {@link commonRunLength} — neither document is flattened to a full
 *  string. This matters because the host→webview content path is deliberately
 *  uncapped (no `MAX_CONTENT_LENGTH`), so a large externally-changed file would
 *  otherwise transiently hold both `Text` structures AND two full-document
 *  strings. Only the divergent middle is ever materialised, as the `insert`
 *  sub-`Text`. The scan mirrors the shared string core `commonAffixLengths`
 *  (src/shared/minimal-span.ts) — same longest-common-prefix-then-capped-suffix
 *  logic — and test/webview/cm-seed-reseed-change.test.ts pins the two in
 *  lockstep. It cannot reuse that core directly: the core needs O(1) random
 *  access (`charCodeAt`), which `Text` does not offer — its cheap primitive is
 *  sequential chunk iteration, and reusing the core would mean flattening (the
 *  allocation this avoids) or O(n log n) per-char slicing. */
export function computeReseedChange(
  oldDoc: Text,
  newDoc: Text
): { from: number; to: number; insert: Text } {
  const oldLen = oldDoc.length;
  const newLen = newDoc.length;
  // Longest common prefix, naturally bounded by the shorter document.
  const maxPrefix = Math.min(oldLen, newLen);
  const prefix = commonRunLength(oldDoc, newDoc, maxPrefix, 1);
  // Longest common suffix, capped at the code units the prefix has not already
  // claimed — the non-negative-span guard (keeps `from <= to` when the shared
  // prefix and suffix runs overlap, e.g. "aaa" -> "aa"). Mirrors
  // commonAffixLengths' `maxSuffix = maxPrefix - prefix`.
  const suffix = commonRunLength(oldDoc, newDoc, maxPrefix - prefix, -1);
  // The webview needs no CRLF snap because both operands are already LF-internal
  // (see splitToCmText). `insert` is a sub-`Text` (no re-split, no flatten).
  return {
    from: prefix,
    to: oldLen - suffix,
    insert: newDoc.slice(prefix, newLen - suffix),
  };
}

/** Count the leading (`dir` 1) or trailing (`dir` -1) UTF-16 code units shared
 *  by two CM `Text` docs, capped at `max`. Walks both trees chunk-by-chunk with
 *  `Text.iter(dir)` — the strings it yields are compared in place, so neither
 *  doc is flattened. `Text.iter` yields one line string (or one `"\n"` break)
 *  per step — NOT a whole `TextLeaf` block — so a "chunk" here is a single line.
 *  Both operands are LF-internal (splitToCmText), so those line strings plus the
 *  `"\n"` breaks concatenate to exactly `toString()`; comparing the chunk
 *  streams is therefore identical to comparing the full strings. `pa`/`pb` track
 *  each side independently because a length-changed line leaves one cursor
 *  mid-line while the other has already exhausted its line. For `dir` -1 the
 *  iterator yields the lines from last to first with each string in normal
 *  order, so each is compared from its own trailing edge. */
function commonRunLength(a: Text, b: Text, max: number, dir: 1 | -1): number {
  const ia = a.iter(dir);
  const ib = b.iter(dir);
  let sa = "";
  let sb = "";
  let pa = 0; // code units already consumed from `sa`'s scan edge
  let pb = 0;
  let matched = 0;
  while (matched < max) {
    if (pa >= sa.length) {
      if (ia.next().done) {
        break;
      }
      sa = ia.value;
      pa = 0;
      continue;
    }
    if (pb >= sb.length) {
      if (ib.next().done) {
        break;
      }
      sb = ib.value;
      pb = 0;
      continue;
    }
    const n = Math.min(sa.length - pa, sb.length - pb, max - matched);
    let k = 0;
    if (dir > 0) {
      while (k < n && sa.charCodeAt(pa + k) === sb.charCodeAt(pb + k)) {
        k++;
      }
    } else {
      while (
        k < n &&
        sa.charCodeAt(sa.length - 1 - pa - k) === sb.charCodeAt(sb.length - 1 - pb - k)
      ) {
        k++;
      }
    }
    matched += k;
    pa += k;
    pb += k;
    if (k < n) {
      break; // mismatch inside the overlap — done
    }
  }
  return matched;
}
