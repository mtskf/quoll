// Enter in a bullet / ordered / task list item continues the list on the next
// line — the Notion/Obsidian "keep the list going" ergonomic. On a NON-EMPTY
// item Enter inserts the next marker (bullet glyph preserved; ordered number
// incremented and delimiter preserved; a task continues as an unchecked `- [ ]`)
// and, for an ordered list, renumbers the following siblings so the run stays
// sequential. On an EMPTY marker line Enter removes the marker, exiting the list;
// a marker line whose item owns a body below (`-\n  text`, `- [ ] \n\n  text`)
// continues instead.
//
// PARSE BUDGET: an insert that changes the content column, or that puts a bare
// new marker above a blank line, needs a tree that shows the item closed; without
// one, Enter is consumed and the document is not changed. A bare or checkbox-only
// marker line whose emptiness cannot be judged is consumed the same way. A bare
// new item that takes the rest of the caret line's paragraph is dispatched only
// when a parse of the result, bounded by that paragraph's last line, shows the
// item holding it; a failed check or a missed budget is consumed with no edit too.
//
// TRIGGER / DEFER: the command runs on EVERY Enter, so the hot path stays cheap
// (a plain-paragraph caret is rejected after a caret-line-bounded parse). It
// DEFERS (returns false → the default Enter / fencedCodeEnterKeymap runs) for:
//   - read-only, non-empty / multi-range selections;
//   - a caret inside the leading YAML frontmatter (line-native, not a Lezer node —
//     a `  - x` sequence line parses as a BulletList, so guard explicitly);
//   - a non-list caret, or a caret inside a FencedCode / CodeBlock — including a
//     fence opener ON the marker line (`- ```\`, or Blockquote-wrapped `- > ``` `),
//     which fencedCodeEnterKeymap owns (caretInCode resolves AT the caret);
//   - a blockquote nested in the item (`- > quote`), which the upstream
//     markdownKeymap handler owns — it preserves the `>` context (caretInBlockquote
//     resolves AT the caret). Deferring keeps the Prec.highest promotion from
//     stealing blockquote Enter (see the factory note; a list nested in a quote
//     `> - x` already defers earlier via listItemAt's `>`-column probe);
//   - a caret not on the item's marker line (a wrapped / loose body line);
//   - a caret before the continuable content but outside the list marker and the
//     checkbox: in the indent, right before the marker, or in the space between
//     the marker and the content / checkbox (`|1. a`, `-| x`, `- |[x] a`).
// A caret strictly INSIDE the list marker or the 3-character checkbox (`1|. a`,
// `- [|x] a`) is consumed with no edit instead: the default Enter would split the
// token, dropping the item's marker or its task (and a body below can leave the
// list). An empty item still exits first, wherever the caret is on its line.
//
// Every edit is ONE ordinary CM transaction (annotated isolateHistory so a single
// undo reverts the whole continuation / exit / renumber), so it rides the normal
// updateListener → edit-sync → host write-lock pipeline and round-trips
// byte-identically. No raw write path.

import { isolateHistory } from "@codemirror/commands";
import { ensureSyntaxTree } from "@codemirror/language";
import { type ChangeSpec, EditorSelection, type EditorState, Prec } from "@codemirror/state";
import { type Command, keymap } from "@codemirror/view";

import { leadingFrontmatterEnd } from "../frontmatter/detect.js";
import { markerLineContent } from "../task-checkbox/task-marker-shape.js";
import {
  blankGapBetween,
  checkboxEndOf,
  classifyItemLines,
  contentColumnFromMarkerLine,
  continuationMarkerFor,
  isCheckboxOnly,
  isEmptyItem,
  parseListMark,
  renumberRun,
  shiftOwnLines,
  warnBudgetMiss,
} from "./list-transform.js";
import {
  caretInBlockquote,
  caretInCode,
  indentLength,
  listItemAt,
  listMarkOf,
  type SyntaxNode,
} from "./list-tree.js";

/** Resolve the ListItem at `markFrom` from a tree parsed through `upto`. Callers pass
 *  the bound they need: the next line's end to judge a bare marker's emptiness, or
 *  `state.doc.length` to re-resolve for the shift and `renumberRun`, since
 *  `listItemAt`'s caret-line-bounded tree does not contain the siblings below the
 *  caret. Fail-closed: a null `ensureSyntaxTree` means the
 *  parse did not reach `upto` within budget, so the list tail may be unparsed —
 *  returning null here makes the caller skip renumber entirely (the insert still
 *  lands unless it would move the content column; the tail keeps its original
 *  numbers) rather than renumber only the visible prefix (a split-brain run,
 *  worse than none). */
function resolveListItemThrough(
  state: EditorState,
  markFrom: number,
  upto: number
): SyntaxNode | null {
  const tree = ensureSyntaxTree(state, upto, 50);
  if (tree === null) {
    // Dev-only signal (QUOLL_PERF-gated, prod byte-identical): a budget miss on a
    // large doc is a retryable no-op, not "nothing to renumber" — mirrors the same
    // warning on the sibling resolveItemAtEof in list-transform.ts.
    warnBudgetMiss("resolveListItemThrough", state);
    return null;
  }
  let item: SyntaxNode | null = tree.resolveInner(markFrom, 1);
  while (item !== null && item.name !== "ListItem") {
    item = item.parent;
  }
  return item;
}

/** Blank in Lezer's and CommonMark's sense: ASCII spaces and tabs only. */
const ASCII_BLANK = /^[ \t]*$/;

/** The item to judge a marker line's emptiness on (`isEmptyItem`): one whose tree
 *  reaches the first line a block of the item can start on, so the tree shows
 *  whether the item owns one — the parser decides, not a copy of its column
 *  rules. For a bare marker that is the line directly below (`bareMarkerOwnsBody`);
 *  a checkbox-only line is content, so its item can own a block after blank lines
 *  and the tree must reach the first non-blank line below. On the last line, or
 *  above only blank lines, the caret-bounded `item` is already complete, so no
 *  parse is requested. Null = that parse missed its budget (unknown). */
function itemThroughFirstBlockLine(
  state: EditorState,
  item: SyntaxNode,
  markFrom: number,
  lineNo: number,
  bare: boolean
): SyntaxNode | null {
  if (lineNo === state.doc.lines) {
    return item; // no line below: the caret-bounded item is already complete
  }
  let below = state.doc.line(lineNo + 1);
  while (!bare && ASCII_BLANK.test(below.text) && below.number < state.doc.lines) {
    below = state.doc.line(below.number + 1);
  }
  if (!bare && ASCII_BLANK.test(below.text)) {
    return item; // only blank lines below: nothing more for the item to own
  }
  return resolveListItemThrough(state, markFrom, below.to);
}

/** How far past the caret line `closedItemWithin` places its request, in
 *  characters. It bounds the request position, not the tree: after an EOF miss
 *  the returned tree can reach further, holding everything the missed attempt
 *  already parsed. A 10 KB GFM parse took about 1.5 ms in Node (2026-11-26), far
 *  inside the 50 ms budget. */
const CLOSURE_LOOKAHEAD = 10_000;

/** On an EOF budget miss, the ListItem at `markFrom` from a tree requested
 *  through the last complete line end within CLOSURE_LOOKAHEAD of `from` — never
 *  EOF, the parse that just missed — but only when that tree holds a node after
 *  the item or one of its ancestors: the parser has moved past the item, so every
 *  line it owns is there and its shift can be computed. Null otherwise. */
function closedItemWithin(state: EditorState, markFrom: number, from: number): SyntaxNode | null {
  const cap = from + CLOSURE_LOOKAHEAD;
  const last = state.doc.lineAt(Math.min(cap, state.doc.length));
  const upto = last.to <= cap && last.to < state.doc.length ? last.to : last.from - 1;
  if (upto <= from) {
    return null;
  }
  const item = resolveListItemThrough(state, markFrom, upto);
  for (let n = item; n !== null; n = n.parent) {
    if (n.nextSibling !== null) {
      return item;
    }
  }
  return null;
}

/** Whether, in `after` (the document once the edit lands), the bare item whose
 *  marker is at `markFrom` holds one Paragraph that starts on the line below the
 *  marker and ends at `paraTo`. Asked of the parser, bounded by `paraTo`'s line:
 *  the text that used to continue a paragraph may start a block of its own (a
 *  list, a heading, a link reference) once it is the first line of an item. */
function ownsParagraphBelow(after: EditorState, markFrom: number, paraTo: number): boolean {
  const item = resolveListItemThrough(after, markFrom, after.doc.lineAt(paraTo).to);
  const mark = item === null ? null : listMarkOf(item);
  const para = mark?.nextSibling ?? null;
  return (
    mark !== null &&
    mark.from === markFrom &&
    para !== null &&
    para.name === "Paragraph" &&
    para.to === paraTo &&
    after.doc.lineAt(para.from).number === after.doc.lineAt(markFrom).number + 1
  );
}

export const continueListOnEnter: Command = (view) => {
  const { state } = view;
  if (state.readOnly) {
    return false;
  }
  const sel = state.selection.main;
  if (!sel.empty || state.selection.ranges.length > 1) {
    return false;
  }
  const head = sel.head;
  // Frontmatter is line-native (not a Lezer node); YAML sequence lines parse as
  // BulletList, so defer explicitly when the caret is inside the leading span.
  if (head <= leadingFrontmatterEnd(state)) {
    return false;
  }
  const caretLine = state.doc.lineAt(head);
  const item = listItemAt(state, head);
  if (item === null) {
    return false;
  }
  const mark = listMarkOf(item);
  if (mark === null) {
    return false;
  }
  // Only continue from the item's MARKER line; a caret on a wrapped / loose body
  // line falls through to the default Enter.
  if (state.doc.lineAt(mark.from).number !== caretLine.number) {
    return false;
  }
  // A fence opener ON the marker line (`- ```\`, or wrapped `- > ``` `) resolves
  // to the ListItem via the marker probe; fencedCodeEnterKeymap owns it. Resolve
  // AT the caret (catches the blockquote-wrapped case a content-name check misses).
  if (caretInCode(state, head)) {
    return false;
  }
  // A blockquote nested in THIS item (`- > quote`) is the upstream markup handler's
  // domain — defer so it continues the quote (`- > q\n  > `) instead of Quoll
  // splitting into a sibling list marker (`- > q\n- `, dropping the quote). This is
  // the case the Prec.highest promotion would otherwise steal (regression caught in
  // review). The opposite nesting (a list INSIDE a blockquote, `> - x`) already
  // defers earlier: listItemAt's marker-column probe lands on the `>` QuoteMark and
  // returns null. This guard covers it too as belt-and-suspenders, keeping upstream
  // the sole owner of all blockquote continuation per the documented fallback contract.
  if (caretInBlockquote(state, head)) {
    return false;
  }
  const ordered = item.parent?.name === "OrderedList";
  const bullet = item.parent?.name === "BulletList";
  if (!ordered && !bullet) {
    return false;
  }
  const indent = state.doc.sliceString(caretLine.from, mark.from);
  // Marker-line decision first, from the tree near the caret: only a bare or a
  // checkbox-only line can be empty, and whether its item owns a body is read from
  // a tree through the first line a block of it can start on (the same
  // `isEmptyItem` the Shift-Tab planner uses). Three outcomes: empty → exit;
  // unknown → no edit; otherwise continue. No EOF parse until an edit is known to land.
  const lineContent = markerLineContent(state, mark);
  const bare = lineContent === null;
  const markerOnly = bare || isCheckboxOnly(state, lineContent);
  const judged = markerOnly
    ? itemThroughFirstBlockLine(state, item, mark.from, caretLine.number, bare)
    : item;
  if (judged === null) {
    // Emptiness unknown: neither exit (could orphan a body) nor continue (could
    // add a marker under an empty item). Consume Enter, no edit.
    return true;
  }
  if (isEmptyItem(state, judged)) {
    // Empty item → remove the whole marker line, exiting the list. Uniform across
    // nesting: no outdent (outdentListItem shifts whitespace only and would leave
    // a duplicate ordered number at the promoted level — Codex review 2026-07-11).
    view.dispatch({
      changes: { from: caretLine.from, to: caretLine.to },
      selection: EditorSelection.cursor(caretLine.from),
      userEvent: "delete",
      annotations: isolateHistory.of("full"),
    });
    return true;
  }
  // Enter never splits the list marker or the checkbox token: a caret strictly
  // inside either (`1|. a`, `- [|x] a`) is consumed with no edit.
  const checkboxEnd = bare ? null : checkboxEndOf(state, lineContent);
  if (
    (mark.from < head && head < mark.to) ||
    (checkboxEnd !== null && checkboxEnd - 3 < head && head < checkboxEnd)
  ) {
    return true;
  }
  // A bare marker line that owns a body below continues from the marker end:
  // a caret anywhere in the trailing padding (`-| \n  body`) inserts at the line
  // end, so the body moves under the new item and nothing is deleted. Otherwise
  // continuable content starts after the checkbox for a task, else at the
  // content's start. Any other caret before it (the indent, right before the
  // marker, the space before the content / checkbox) defers to the default Enter.
  const contentStart = bare ? mark.to : (checkboxEnd ?? lineContent.from);
  if (head < contentStart) {
    return false;
  }
  const markerStr = continuationMarkerFor(state, item);
  if (markerStr === null) {
    // No representable next marker (the 9-digit ordered cap). A bare or
    // checkbox-only line owns a body here, and upstream Enter would strip the
    // marker or the checkbox and orphan it, so consume Enter without an edit;
    // content-bearing items keep the default Enter.
    return markerOnly;
  }
  const at = bare ? caretLine.to : head;
  // The edit lands, so resolve the item past the caret line — the caret-bounded
  // `item` sees neither its own lines below nor the following siblings. One EOF
  // parse serves shift and renumber; on a miss, a bounded parse that proves the
  // item closed still serves the shift, and the renumber (it needs EOF) is skipped.
  const eofItem = resolveListItemThrough(state, mark.from, state.doc.length);
  const ownItem = eofItem ?? closedItemWithin(state, mark.from, caretLine.to);
  // The tail can add marker padding. Use the complete new line so the item's
  // own lines move to the column where the split content begins.
  const tail = state.doc.sliceString(at, caretLine.to);
  const newContentCol = contentColumnFromMarkerLine(
    indent + markerStr + tail,
    indent.length + markerStr.indexOf(" "),
    state.tabSize
  );
  const oldContentCol = contentColumnFromMarkerLine(
    caretLine.text,
    mark.to - caretLine.from,
    state.tabSize
  );
  // A tail of only ASCII spaces / tabs (not trim(): U+00A0 is content) makes the
  // new line a bare marker, which owns only a block directly below it
  // (`blankGapBetween`): the item's first own line must not sit after a blank line.
  const newBare = ASCII_BLANK.test(tail) && parseListMark(markerStr.trim()) !== null;
  if (
    ownItem === null &&
    (newContentCol !== oldContentCol || (newBare && caretLine.number < state.doc.lines))
  ) {
    // The item's lines are unknown and the insert could strand them: the new
    // marker moves the content column (`9.` → `10. `), or a bare new marker would
    // sit above a line that may be a blank or a lazy line of this item. Do nothing
    // — but consume Enter, since upstream would strip the marker.
    return true;
  }
  // A bare new marker owns only what sits directly below it, at its content column.
  //   - The caret line's paragraph continues below (an indented or a lazy line):
  //     the rest of the paragraph becomes the new item's, as on 1.6.4, so its next
  //     line is set to exactly the new content column (lower is not owned; four or
  //     more past it is code). That text may start a block of its own once it opens
  //     an item (`2. y`, `[a]: b`, a nested marker), so `ownsParagraphBelow` checks
  //     the result before it is dispatched.
  //   - Otherwise the new line goes after any blank lines above the item's first
  //     own line, so that line stays directly below it.
  let insertAt = at;
  let pinned: { from: number; to: number; insert: string } | null = null;
  let rest: number | null = null; // end of the caret line's paragraph, when it continues below
  if (newBare && ownItem !== null) {
    // The block the caret line's end lies strictly inside, if any: a Paragraph
    // there is one that continues on the line below.
    let para: SyntaxNode | null = ownItem.resolveInner(caretLine.to, 1);
    while (para !== null && para.name !== "Paragraph" && para.name !== "ListItem") {
      para = para.parent;
    }
    if (para !== null && para.name === "Paragraph" && para.to > caretLine.to) {
      rest = para.to;
      const below = state.doc.line(caretLine.number + 1);
      pinned = {
        from: below.from,
        to: below.from + indentLength(below.text),
        insert: " ".repeat(newContentCol),
      };
    } else {
      const firstOwn = classifyItemLines(state, ownItem, oldContentCol).ownLines[0];
      if (firstOwn !== undefined) {
        const gap = blankGapBetween(state, caretLine.number, firstOwn);
        if (gap === null) {
          return true; // text in the gap: nothing safe to move, so no edit
        }
        insertAt = gap.to;
      }
    }
  }
  const insert = `\n${indent}${markerStr}`;
  const moved = insertAt !== at;
  const caret = insertAt - (moved ? tail.length : 0) + insert.length;
  const changes: ChangeSpec[] = moved
    ? [
        { from: at, to: caretLine.to },
        { from: insertAt, insert: insert + tail },
      ]
    : [{ from: at, insert }];
  // All edits below sit past `insertAt`, so the caret is unaffected.
  if (ownItem !== null) {
    const skip = pinned === null ? 0 : caretLine.number + 1;
    changes.push(...shiftOwnLines(state, ownItem, newContentCol, skip, false));
  }
  if (pinned !== null && state.doc.sliceString(pinned.from, pinned.to) !== pinned.insert) {
    changes.push(pinned);
  }
  if (ordered) {
    // Keep the contiguous ordered run sequential.
    const precedingShape = parseListMark(state.doc.sliceString(mark.from, mark.to));
    if (eofItem !== null && precedingShape !== null && precedingShape.kind === "ordered") {
      // The inserted item's own number is precedingNumber + 1 (continuationMarkerFor's
      // ordered branch); the first following sibling continues one past that.
      const editedNumber = precedingShape.number + 1;
      changes.push(...renumberRun(state, eofItem, editedNumber + 1));
    }
  }
  const tr = state.update({
    changes,
    selection: EditorSelection.cursor(caret),
    userEvent: "input",
    annotations: isolateHistory.of("full"),
    scrollIntoView: true,
  });
  if (
    rest !== null &&
    !ownsParagraphBelow(tr.state, at + 1 + indent.length, tr.changes.mapPos(rest, -1))
  ) {
    return true; // the rest of the paragraph would not stay one paragraph of the new item
  }
  view.dispatch(tr);
  return true;
};

/** Keymap: Enter → continue / exit a list item. `Prec.highest` so it wins over
 *  the upstream `markdownKeymap` Enter (`insertNewlineContinueMarkup`, mounted at
 *  `Prec.high` by quollMarkdownLanguage). Equal-precedence keymaps resolve in
 *  registration order and the language mounts FIRST, so at a matching `Prec.high`
 *  upstream shadowed this handler in list contexts — it returns true for
 *  bullet/ordered items, so Quoll's marker/renumber/exit semantics never ran
 *  (visible for non-sequential ordered runs, whose renumber upstream omits).
 *  Raising to `Prec.highest` makes Quoll own PLAIN list-item Enter, but the
 *  command still DEFERS (returns false) for blockquote-involved carets so upstream
 *  keeps all blockquote continuation, and for a fence opener on a marker line so
 *  fencedCodeEnterKeymap (also `Prec.highest`, registered after) wins — upstream is
 *  the blockquote / Backspace `deleteMarkupBackward` fallback. Pinned by
 *  cm-enter-precedence.test.ts. */
export function listContinuationKeymap() {
  return Prec.highest(keymap.of([{ key: "Enter", run: continueListOnEnter }]));
}
