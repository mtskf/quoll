// Inline link syntax-token reveal. Walks the Lezer GFM tree for Link nodes
// (`[text](url)` form ONLY — reference links and images are out of scope
// for C4b: reference links have no URL child to gate; images live in C7).
//
// For each inline Link with a URL child, emits decorations for every
// LinkMark child (`[`, `]`, `(`, `)`) and the URL child:
//   - REVEAL (Decoration.mark "quoll-syntax-reveal") when any selection
//     range intersects the outer Link node range. Mirror of the inline-
//     mark-reveal contract.
//   - HIDE (Decoration.replace) otherwise. Each child's exact [from, to)
//     range, plus the gap between the destination and the closing `)` —
//     where an optional link title (`"…"` / `'…'` / `(…)`) lives — so the
//     title never renders as prose. A gap that wraps onto later lines hides
//     row by row (see hideTitleGap).
// Additionally, when HIDDEN, emits a Decoration.mark "quoll-link-clickable"
// over the link's inline content range (`[text]` interior — the substring
// between `[` and `]`) IF a click on the destination would DO something.
// Actionability is decided in two stages — cm/link-target.ts classifies the
// destination string, cm/link-resolve.ts answers the part that depends on THIS
// document (does a `#slug` name a real heading?) — and cm/link-handlers.ts
// gates the click on that same pair, so the pointer cursor means "the webview
// will act on this click". Before that gate existed, a relative non-.md link
// (`[x](./photo.png)`) rendered identically to a working link and then did
// nothing. In REVEALED state the marker drops for every link (user is editing,
// not clicking).
//
// Read that promise at its true strength — it is NOT "this link opens". The
// webview owns no path, so it cannot evaluate host-side containment: a
// relative `.md` target resolving outside the workspace still classifies as
// actionable and still gets a pointer. The caret move is lost either way —
// preventDefault eats it before the host ever sees the escape — but the drop is
// not silent: links/handle-open-link.ts toasts on the containment arm alone
// (see its header for why that is the ONE rejection that speaks, and why an
// `open-link-rejected` host→webview channel, which would buy the caret move
// back, was considered and declined).
//
// A `#slug` fragment is the one class whose actionability depends on the
// DOCUMENT rather than the destination alone, so the pointer is gated on the
// same resolution the click uses (cm/link-resolve.ts): a slug that names a real
// heading gets the pointer and scrolls; an unmatched one gets neither, and the
// click stays a caret move. Two caveats, both deliberate. The lookup is memoised
// per Lezer tree, so a table-of-contents document pays one heading walk per
// rebuild rather than one per link. And this path passes NO parse budget — it
// reads only the viewport tree — so in a large document a heading far below the
// fold may not be visible to it yet, and its link shows no pointer while the
// click (which does force a complete parse) still works. That asymmetry is the
// safe direction: a missing affordance, never a dead click.
//
// Reveal-trigger range is the OUTER Link node range (mirror of
// inline-mark-reveal). Click-to-open behaviour is wired separately in
// src/webview/cm/link-handlers.ts.

import { Decoration, type DecorationSet } from "@codemirror/view";

import { decodeMarkdownDestination } from "../../../markdown/url-decode.js";
import { linkDestination } from "../link-destination.js";
import { isActionableLinkTarget, resolveLinkTarget } from "../link-resolve.js";
import { classifyLinkTarget } from "../link-target.js";
import { buildSortedRangeSet } from "../sorted-range-set.js";

import { HIDE, intersectsAnySelection, REVEAL_MARK } from "./shared.js";
import type { BuildContext, DecorationProvider } from "./types.js";

/** Marker applied to the link's inline content range while HIDDEN so the
 *  user sees a pointer cursor. CSS rule lives in src/webview/styles.css
 *  (`.quoll-link-clickable { cursor: pointer; }`). Sharing the instance
 *  for the same RangeSet dedup benefit shared.ts uses for REVEAL_MARK. */
const CLICKABLE = Decoration.mark({ class: "quoll-link-clickable" });

/** The span between a link's destination and its closing `)`, with the quote
 *  marks that fall inside it. */
interface TitleGap {
  from: number;
  to: number;
  quoteMarkEnds: number[];
}

/** Hide the gap `[from, to)` between a link's destination and its closing `)`
 *  one row at a time. This provider runs in a ViewPlugin, where CodeMirror
 *  rejects a replace over a line break, so a title wrapped onto later lines
 *  (`[t](u\n"x")`) cannot go as one range. Each row keeps its line break and
 *  its leading indentation, and a continuation row starts after its `>` quote
 *  marks and the whitespace they absorb: those belong to blockquote-reveal,
 *  which hides or reveals them by the caret's row.
 *
 *  Viewport-only: every hide lies inside `visible`, and no source outside it
 *  is read. So a row CodeMirror shows only in part (a long line split by a
 *  line gap) is neither scanned from its start nor hidden past the viewport:
 *  its hide starts where the viewport does, hiding any indentation left on
 *  screen at that edge. `quoteMarkEnds` is the ascending `to` of every
 *  QuoteMark inside this gap that the provider's walk touched in `visible` —
 *  from that walk, not the Link's children, because Lezer nests a mark inside
 *  the deepest element spanning it, so a newline inside the title puts it
 *  under `LinkTitle`. A mark the walk did not touch lies wholly outside
 *  `visible`, so no hide covers it. The one exception is the whitespace after
 *  such a mark when the viewport opens inside it: the visible rest of that
 *  whitespace is hidden here with the title, even on the caret's row, where
 *  blockquote-reveal would have shown it. This is the same edge as the
 *  indentation above: a row seen only in part hides from the viewport start. */
function hideTitleGap(
  state: BuildContext["state"],
  { from, to, quoteMarkEnds }: TitleGap,
  visible: { from: number; to: number },
  emit: (from: number, to: number, deco: Decoration) => void
): void {
  const lo = Math.max(from, visible.from);
  const hi = Math.min(to, visible.to);
  if (lo > hi) {
    return;
  }
  let k = 0;
  const last = state.doc.lineAt(hi).number;
  for (let n = state.doc.lineAt(lo).number; n <= last; n++) {
    const line = state.doc.line(n);
    const end = Math.min(to, line.to, visible.to);
    let start =
      from > line.from || line.from < visible.from
        ? Math.max(from, visible.from)
        : skipBlanks(state, line.from, end);
    for (; k < quoteMarkEnds.length && quoteMarkEnds[k] <= line.to; k++) {
      // `>=`: a mark ending exactly where the viewport opens still owns the
      // whitespace after it.
      if (quoteMarkEnds[k] >= start) {
        start = skipBlanks(state, quoteMarkEnds[k], end);
      }
    }
    emit(start, end, HIDE);
  }
}

/** First position at or after `pos` that is not a space or tab, or `limit`
 *  if the run reaches it (`pos` itself when already past it). */
function skipBlanks(state: BuildContext["state"], pos: number, limit: number): number {
  let p = pos;
  while (p < limit && /[ \t]/.test(state.doc.sliceString(p, p + 1))) {
    p += 1;
  }
  return p;
}

export const linkReveal: DecorationProvider = {
  build(ctx): DecorationSet {
    // Flat-array-then-sort pattern (review fix #9 from C4a's inline-mark
    // provider): Lezer pre-order DFS visits a Link's children between its
    // own enter/leave, so emitting straight to the builder violates the
    // "from is non-decreasing" contract. buildSortedRangeSet sorts by
    // from→to before insertion.
    const out: Array<{ from: number; to: number; deco: Decoration }> = [];
    for (const range of ctx.visibleRanges) {
      const emit = (from: number, to: number, deco: Decoration): void => {
        if (from < to && from < range.to && range.from < to) {
          out.push({ from, to, deco });
        }
      };
      // Title gaps wait until the walk is done: a Link is entered before the
      // quote marks inside it, and hideTitleGap needs them. Each mark goes to
      // the gap it falls in (only the latest gap can hold it: Links do not
      // overlap and the walk is in document order), so a gap only ever sees
      // its own marks.
      const titleGaps: TitleGap[] = [];
      ctx.tree.iterate({
        from: range.from,
        to: range.to,
        enter: (node) => {
          if (node.name === "QuoteMark") {
            const gap = titleGaps.at(-1);
            if (gap !== undefined && node.from >= gap.from && node.to <= gap.to) {
              gap.quoteMarkEnds.push(node.to);
            }
            return;
          }
          // The walk also enters a Link that only touches the range's edge;
          // none of its decorations could show (emit is half-open), so skip it
          // before reading any of its source.
          if (node.name !== "Link" || node.to <= range.from || node.from >= range.to) {
            return;
          }
          // Inline-form Link has a destination; reference-form does not.
          // Skip the latter — C4b is inline-only.
          const destination = linkDestination(node.node, ctx.state.doc);
          if (destination === null) {
            return;
          }
          let contentStart: number | null = null;
          let contentEnd: number | null = null;
          const sub = node.node.cursor();
          if (!sub.firstChild()) {
            return;
          }
          // First child should be a LinkMark `[` at node.from. Use it as
          // the start of inline content (content starts AFTER `[`).
          // Then iterate siblings: a `]` LinkMark closes the inline content.
          do {
            if (sub.name === "LinkMark") {
              const ch = ctx.state.doc.sliceString(sub.from, sub.to);
              if (ch === "[") {
                contentStart = sub.to;
              } else if (ch === "]") {
                contentEnd = sub.from;
              }
            }
          } while (sub.nextSibling());
          const revealed = intersectsAnySelection(ctx.selection, node.from, node.to);
          // Re-walk children to emit a decoration per LinkMark + URL,
          // bounded by the visible range (review fix #9 from C4a — outer
          // tree.iterate is bounded but cursor.nextSibling is not).
          const sub2 = node.node.cursor();
          if (!sub2.firstChild()) {
            return;
          }
          do {
            // Every LinkMark plus the destination URL — never a URL inside
            // the label, which is label text the user must still see.
            if (sub2.name === "LinkMark" || sub2.from === destination.from) {
              // While HIDDEN, the closing `)` also takes everything between
              // the destination and itself: an optional title (`"…"`, `'…'`,
              // `(…)`) and its surrounding whitespace. The title is link
              // metadata, not prose, so leaving it would render
              // `see text "My title" end`. When REVEALED the source shows as
              // is, so no mark is needed for that gap.
              if (!revealed && sub2.name === "LinkMark" && sub2.from > destination.to) {
                titleGaps.push({ from: destination.to, to: sub2.from, quoteMarkEnds: [] });
              }
              emit(sub2.from, sub2.to, revealed ? REVEAL_MARK : HIDE);
            }
          } while (sub2.nextSibling());
          // Emit the clickable marker over [contentStart, contentEnd) when
          // HIDDEN, the content range is non-empty, it is inside the visible
          // window, AND a click on the destination would actually DO something
          // (the honest-pointer contract in the header). `resolveLinkTarget` +
          // `isActionableLinkTarget` are the SAME pair link-handlers.ts gates
          // the click on, so the pointer never OVER-promises. It can
          // under-promise, and only in one documented way: the click passes a
          // parse budget and this path passes "viewport-only", so a heading
          // below the parsed region may show no pointer while the click still
          // scrolls (the header's asymmetry — a missing affordance, never a
          // dead click).
          //
          // Cost: one doc slice + decode + classify per VISIBLE link whose marks
          // are hidden — placed last in the && chain so it runs only for links
          // that would otherwise get the marker. NOTE the resolve step is the
          // one piece here NOT bounded by the visible range: the first FRAGMENT
          // link after a tree change pays a whole-tree heading walk
          // (buildSlugIndex), memoised per Tree afterwards — so once per
          // keystroke, not once per link. See cm/link-resolve.ts's
          // SLUG_INDEX_CACHE comment.
          //
          // NOT wrapped in try/catch on purpose: classifyLinkTarget is total by
          // contract (pinned against a hostile matrix in
          // test/webview/cm-link-target.test.ts) and resolveLinkTarget is total
          // by contract too — its one throwing primitive in reach, `doc.lineAt`
          // over a stale tree, is guarded in buildSlugIndex and pinned by
          // test/webview/cm-link-resolve.test.ts's "skips a heading the STALE
          // tree places past the end of a shortened document". The
          // orchestrator's per-provider guard is the safety net; a local catch
          // would add only silence — see cm/link-target.ts's "TOTALITY IS A
          // HARD CONTRACT" header for the full argument.
          if (
            !revealed &&
            contentStart !== null &&
            contentEnd !== null &&
            contentStart < contentEnd &&
            contentStart < range.to &&
            range.from < contentEnd &&
            isActionableLinkTarget(
              resolveLinkTarget(
                ctx.state,
                ctx.tree,
                classifyLinkTarget(
                  decodeMarkdownDestination(
                    ctx.state.doc.sliceString(destination.from, destination.to)
                  )
                ),
                // "viewport-only" is the whole reason this reads as a named arm
                // rather than an omitted budget: forcing a parse here would run
                // on every viewport and selection rebuild.
                "viewport-only"
              )
            )
          ) {
            out.push({ from: contentStart, to: contentEnd, deco: CLICKABLE });
          }
        },
      });
      for (const gap of titleGaps) {
        hideTitleGap(ctx.state, gap, range, emit);
      }
    }
    return buildSortedRangeSet(out, (entry) => [entry.from, entry.to, entry.deco]);
  },
};
