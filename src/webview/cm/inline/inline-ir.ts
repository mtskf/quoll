// The neutral CommonMark inline tokenizer + IR that BOTH the table-cell
// renderer (table/cell-render.ts) and the block-image widget (image/image-field.ts)
// consume. It owns the DOM-free half of the pipeline:
//
//   tokenize(raw) → Segment<CellLeaf>[]
//     → resolveInline(segments) → Resolved<CellLeaf>[]   [inline-emphasis.ts]
//
// exposed as `parseCellInline`, plus the `commonMarkAltText` string-content
// flattener built on the same IR. The DOM rendering (renderReadonly /
// renderCellInline) lives in table/cell-render.ts, which drives this IR.
//
// Living in a neutral `cm/inline/` module (rather than in table/) is what lets
// image/image-field.ts reuse `commonMarkAltText` WITHOUT importing from table/,
// dissolving the former table ⇄ image import cycle (the block-image widget and
// the table cell renderer both parse inline alt/label text identically; only the
// callers' block-level preprocessing differs, see below).
//
// The `tokenize` pass handles constructs that bind tighter than emphasis —
// inline links `[text](url)`, images `![alt](url)`, autolinks `<url>`, inline
// code `` `code` ``, and CommonMark §6.1 backslash escapes (raw HTML displays as
// literal source but hides its brackets) — and emits
// emphasis `*`/`_` delimiter runs (with their §6.2 left/right-flanking flags)
// for `resolveInline`, which runs the full CommonMark §6.4 delimiter-stack
// algorithm (nesting, rule of 3, `***triple***` splitting).
//
// Every URL is FIRST decoded then gated via the SHARED
// `renderSafeMarkdownDestination` (cm-side wrapper over the canonical
// `decodeMarkdownDestination` + `renderSafeUrl`). Without the decode step,
// `javascript&#58;…` and `javascript\:…` look schemeless to `isAllowedUrl`'s
// regex, get classified as "relative", and ship as a live `<a href>` that the
// browser resolves back into a JS URL → XSS. Routing both this tokenizer and the
// block-image widget through the one shared function keeps the two render gates
// from drifting. The URL-safety verdict is computed here and carried in the IR
// leaf; renderReadonly (in cell-render.ts) only reads it.

import { renderSafeMarkdownDestination } from "../../../markdown/render-safe-markdown-destination.js";
import type { AllowlistedUrl } from "../../../markdown/url-allowlist.js";
import { type Resolved, resolveInline, type Segment, type Span } from "./inline-emphasis.js";

// Per-construct IR leaf type. Each leaf carries source-position spans for
// every syntactic boundary so PR2 can dim punctuation characters independently.
// No leaf stores literal text — renderReadonly derives strings by slicing `raw`.
// A link also carries its label's resolved inline content (`children`, spans in
// the same `raw`), built by the tokenizer from the label's own segments, so the
// renderer and the alt flattener read the label without re-parsing it. An image
// carries no children: its alt is an attribute, flattened by commonMarkAltText.
export type CellLeaf =
  | { kind: "escape"; marker: Span; char: Span }
  | { kind: "code"; openFence: Span; content: Span; closeFence: Span }
  | {
      kind: "link";
      openBracket: Span;
      label: Span;
      children: Resolved<CellLeaf>[];
      closeBracket: Span;
      openParen: Span;
      dest: Span;
      closeParen: Span;
      safeUrl: AllowlistedUrl | null;
    }
  | {
      kind: "image";
      bang: Span;
      openBracket: Span;
      alt: Span;
      closeBracket: Span;
      openParen: Span;
      dest: Span;
      closeParen: Span;
      safeUrl: AllowlistedUrl | null;
    }
  | {
      kind: "autolink";
      openAngle: Span;
      content: Span;
      closeAngle: Span;
      safeUrl: AllowlistedUrl | null;
    };
// NOTE: `~~strikethrough~~` and `==highlight==` are NOT leaves. They are emitted
// as delimiter runs (see the tokenizer arm below) that resolveInline pairs into
// `del`/`mark` emphasis-wrap nodes — sharing the ONE delimiter stack with `*`/`_`
// so a mark interleaves with emphasis exactly as @lezer/markdown resolves it.

// Exhaustiveness guard for the `CellLeaf` discriminated union: if a future
// leaf kind is added without a matching render/flatten arm, the `switch`
// default narrows `x` to `never` only when every kind is handled — so the call
// fails to type-check, surfacing the gap at compile time instead of silently
// dropping the leaf at runtime. Exported so cell-render.ts's renderReadonly
// reuses the one guard.
export function assertNever(x: never): never {
  throw new Error(`Unhandled CellLeaf kind: ${JSON.stringify(x)}`);
}

// Maximum wrapper-nesting depth (emphasis wrappers and link labels) the display
// walkers (renderReadonly in cell-render.ts, flattenInlineText below) descend
// before falling back to inert literal source text. Generous headroom over any
// real Markdown (real nesting is ≤ ~3) yet far below the ~10k JS call-stack limit, so a crafted deep nest
// (`*…a…*`, depth O(input length)) renders literal instead of overflowing the
// stack. `toResolved` (inline-emphasis.ts) is iterative and needs no cap; this
// bounds only the recursive DOM/string walkers that consume its tree. Lives
// here (not the generic engine) because the cap is a display-walker policy, and
// cell-render.ts already imports from this module.
export const MAX_INLINE_NESTING_DEPTH = 100;

// Single chokepoint for the decode → gate pipeline. Every link / image /
// autolink destination passes through here, which routes to the SHARED
// renderSafeMarkdownDestination so the table-cell render-gate cannot drift
// from the block-image render-gate (image/image-field.ts): the same decode
// (so `javascript&#58;…` / `javascript\:…` resolve to `javascript:…`) and the
// same allowlist gate. Returns the safe URL string or null when not allowed.
function resolveDest(rawDest: string): AllowlistedUrl | null {
  const safe = renderSafeMarkdownDestination(rawDest);
  return safe.kind === "safe" ? safe.url : null;
}

// CommonMark "Unicode whitespace character": Unicode Zs (which includes the
// regular space U+0020) plus tab, LF, FF, CR. Deliberately NOT JS `\s`, which
// also matches vertical tab (U+000B), BOM (U+FEFF), and Zl/Zp — none of which
// CommonMark treats as whitespace (they would wrongly disqualify a flanking
// run). A whole cell's start/end count as whitespace (CELL_EDGE, the " "
// sentinel from charAfter / charBefore, is in Zs).
function isWhitespace(ch: string): boolean {
  return ch === "\t" || ch === "\n" || ch === "\f" || ch === "\r" || /^\p{Zs}$/u.test(ch);
}

// CommonMark "punctuation character": an ASCII punctuation character, or any
// Unicode P (punctuation) OR S (symbol) category code point — symbols such as
// `©` and currency/math signs ARE punctuation for flanking. The `u` flag with
// `^…$` matches one whole code point, so an astral character passed in from
// charBefore / charAfter classifies correctly.
const ASCII_PUNCT = /[!-/:-@[-`{-~]/;
function isPunct(ch: string): boolean {
  return ASCII_PUNCT.test(ch) || /^[\p{P}\p{S}]$/u.test(ch);
}

// Exclusive end of the backtick run starting at `start`.
function backtickRunEnd(s: string, start: number): number {
  let end = start;
  while (s[end] === "`") {
    end++;
  }
  return end;
}

// CommonMark §6.1 closer lookup: `find(length, from)` returns the start of the
// first backtick run of exactly `length` at or after `from`, or -1. One O(N)
// pass over the N cell characters indexes every maximal run by length
// (ascending starts); each lookup is then a stateless O(log(r + 1)) binary
// search over the r runs of that length, so an unclosed opener never rescans
// the rest of the cell.
function backtickCloserFinder(s: string): (length: number, from: number) => number {
  const runsByLength = new Map<number, number[]>();
  for (let i = s.indexOf("`"); i !== -1; ) {
    const end = backtickRunEnd(s, i);
    const starts = runsByLength.get(end - i) ?? [];
    starts.push(i);
    runsByLength.set(end - i, starts);
    i = s.indexOf("`", end);
  }
  return (length, from) => {
    const starts = runsByLength.get(length) ?? [];
    let lo = 0;
    let hi = starts.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (starts[mid] < from) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    return lo < starts.length ? starts[lo] : -1;
  };
}

// URI autolink (CommonMark §6.5), in this tokenizer's established shape: a
// scheme, `:`, then a non-empty body without whitespace, `<` or `>`. It is
// sticky, so a match attempt at `i` stops at the first disqualifying character
// instead of searching the rest of the cell for a `>`.
const AUTOLINK = /<[a-z][a-z0-9+.-]*:[^\s<>]+>/iy;

// Raw HTML (CommonMark §6.6). This tokenizer does not render HTML: it displays
// as literal source. Inside raw HTML every character is literal text, so no
// bracket, backtick, `<`, emphasis delimiter or backslash there acts as one.
// The one exception is a table cell's `\|`, which GFM makes a pipe before
// inline parsing: a whole-cell parse (CELL_EDGE) still tokenizes it as an
// escape. A label / alt slice (LABEL_EDGE) has no cell pipe left to resolve
// (see commonMarkAltText's callers), so there even `\|` is literal. `find(i)`
// returns the end (exclusive) of the raw HTML opened at `i` (a `<`), or -1.
// Tags use commonmark.js's shapes with ASCII whitespace (space, tab, LF, FF,
// CR) only, so no character is both a separator and a value character (that
// overlap made failed matches backtrack exponentially). Comments, processing
// instructions, CDATA and declarations end at a fixed closer; `closerAt`
// remembers the last search per closer, so repeated unterminated openers cost
// one scan, not one each.
const HTML_TAG =
  /<[A-Za-z][A-Za-z0-9-]*(?:[ \t\n\f\r]+[A-Za-z_:][A-Za-z0-9_.:-]*(?:[ \t\n\f\r]*=[ \t\n\f\r]*(?:[!#-&(-;?-_a-\uffff]+|'[^']*'|"[^"]*"))?)*[ \t\n\f\r]*\/?>|<\/[A-Za-z][A-Za-z0-9-]*[ \t\n\f\r]*>/y;
function rawHtmlFinder(s: string): (i: number) => number {
  const last = new Map<string, { from: number; at: number }>();
  // First index of `closer` at or after `from` (tokenizer order: `from` only grows).
  const closerAt = (closer: string, from: number): number => {
    const memo = last.get(closer);
    if (memo !== undefined && from >= memo.from && (memo.at === -1 || from <= memo.at)) {
      return memo.at;
    }
    const at = s.indexOf(closer, from);
    last.set(closer, { from, at });
    return at;
  };
  const endAfter = (closer: string, from: number): number => {
    const at = closerAt(closer, from);
    return at === -1 ? -1 : at + closer.length;
  };
  return (i) => {
    if (s.startsWith("<!--", i)) {
      // `<!-->` and `<!--->` are complete comments (CommonMark 0.31).
      if (s.startsWith(">", i + 4) || s.startsWith("->", i + 4)) {
        return s.indexOf(">", i + 4) + 1;
      }
      return endAfter("-->", i + 4);
    }
    if (s.startsWith("<?", i)) {
      return endAfter("?>", i + 2);
    }
    if (s.startsWith("<![CDATA[", i)) {
      return endAfter("]]>", i + 9);
    }
    if (s.startsWith("<!", i) && /[A-Za-z]/.test(s[i + 2] ?? "")) {
      return endAfter(">", i + 2);
    }
    HTML_TAG.lastIndex = i;
    return HTML_TAG.test(s) ? HTML_TAG.lastIndex : -1;
  };
}

// The full code point (1–2 UTF-16 units) immediately before / after a
// delimiter run. Returning whole code points — not raw `raw[i]` units — keeps
// an astral character adjacent to a run from being read as a lone surrogate,
// which `isPunct` / `isWhitespace` would misclassify. At the start / end of
// the input they return `edge`, the character the parsed string is bounded by:
// CELL_EDGE for a whole cell (a line boundary counts as whitespace), LABEL_EDGE
// for a link label / image alt slice, whose real neighbours are its `[` and `]`
// (punctuation) — so `![*.a**](u)` keeps its `*` runs literal.
const CELL_EDGE = " ";
const LABEL_EDGE = "]";
type Edge = typeof CELL_EDGE | typeof LABEL_EDGE;
function charBefore(s: string, i: number, edge: Edge): string {
  if (i <= 0) {
    return edge;
  }
  const low = s.charCodeAt(i - 1);
  if (low >= 0xdc00 && low <= 0xdfff && i >= 2) {
    const high = s.charCodeAt(i - 2);
    if (high >= 0xd800 && high <= 0xdbff) {
      return s.slice(i - 2, i); // valid surrogate pair — return the whole code point
    }
  }
  return s[i - 1]; // BMP char, or a lone surrogate (classified as a regular char)
}
function charAfter(s: string, i: number, edge: Edge): string {
  if (i >= s.length) {
    return edge;
  }
  return String.fromCodePoint(s.codePointAt(i) as number);
}

// CommonMark delimiter-run flanking. `before`/`after` are the bounding code
// points (the `edge` sentinel at string start/end). The `_` branch enforces the
// intraword-`_` restriction (§6.4): a `_` run can only open when it is not
// right-flanking (or preceded by punctuation), and can only close when it is
// not left-flanking (or followed by punctuation).
function flanking(
  ch: "*" | "_",
  before: string,
  after: string
): { canOpen: boolean; canClose: boolean } {
  const beforeWs = isWhitespace(before);
  const afterWs = isWhitespace(after);
  const beforePunct = isPunct(before);
  const afterPunct = isPunct(after);
  const leftFlanking = !afterWs && (!afterPunct || beforeWs || beforePunct);
  const rightFlanking = !beforeWs && (!beforePunct || afterWs || afterPunct);
  if (ch === "_") {
    // Intraword `_` restriction (CommonMark §6.4).
    return {
      canOpen: leftFlanking && (!rightFlanking || beforePunct),
      canClose: rightFlanking && (!leftFlanking || afterPunct),
    };
  }
  return { canOpen: leftFlanking, canClose: rightFlanking };
}

// Tokenize a cell's raw Markdown into a flat segment list in one left-to-right
// pass. Links / images / autolinks / code spans / backslash escapes are
// resolved here (with the URL-safety gate intact); `*`/`_` emphasis runs become
// delimiter segments for `resolveInline`. Inline constructs bind tighter than
// emphasis, so their inner `*`/`_` never enter the delimiter stack — they are
// owned by the resolved leaf node.
//
// Link brackets follow CommonMark §6.3's opener stack: each `[` / `![` is
// emitted as text and remembered; a `]` pops the NEAREST opener and, when a
// `(dest)` follows, rewinds the segments to that opener and replaces the label
// with one link/image leaf. So labels nest, a `]` closes the innermost open
// label, and the destination is skipped rather than scanned as label text. A
// link deactivates every earlier link opener (links do not nest); an image does
// not. Escapes, code spans and autolinks are matched first as atoms, so a `[`
// or `]` in any of them never reaches the stack. Inside raw HTML everything is
// literal source except a whole cell's `\|` (see rawHtmlFinder).
//
// A link keeps its label's segments as its `children`, resolved on their own:
// CommonMark §6.3 processes a label's emphasis when its link forms, so no
// delimiter inside the label pairs with one outside it. An image's alt segments
// are dropped (its alt is re-read from the `alt` span by commonMarkAltText).
//
// Output is Segment<CellLeaf>[] — a DOM-free IR. Each leaf carries its
// boundary spans and the pre-computed URL-safety verdict; renderReadonly
// drives the DOM from it without re-running the security gate.
function tokenize(raw: string, edge: Edge): Segment<CellLeaf>[] {
  const segments: Segment<CellLeaf>[] = [];
  let textStart = -1; // start of the current pending-text run (-1 = none)
  let textVal = "";

  const flushText = (): void => {
    if (textVal.length > 0) {
      segments.push({
        kind: "text",
        value: textVal,
        span: { from: textStart, to: textStart + textVal.length },
      });
      textVal = "";
      textStart = -1;
    }
  };
  const addChar = (ch: string, pos: number): void => {
    if (textVal.length === 0) {
      textStart = pos;
    }
    textVal += ch;
  };

  const findCloser = backtickCloserFinder(raw);
  const parenCloseOf = new Map<number, number>(); // see parseLinkTail
  // Open `[` / `![`: `segIndex` is where its text segment starts, so a match
  // rewinds `segments` to it. Openers at stack indices below `linkDeadBelow`
  // are inactive for links (an inner link formed above them); image openers
  // stay active. Popping lowers the watermark with the stack, so the check and
  // the deactivation are both O(1).
  const openers: { segIndex: number; from: number; image: boolean }[] = [];
  let linkDeadBelow = 0;
  const rawHtmlEnd = rawHtmlFinder(raw);
  let htmlInertTo = -1; // end of the current raw HTML (see rawHtmlFinder)
  let i = 0;
  while (i < raw.length) {
    // Inside raw HTML only a whole cell's `\|` tokenizes (see rawHtmlFinder).
    if (i < htmlInertTo && !(edge === CELL_EDGE && raw[i] === "\\" && raw[i + 1] === "|")) {
      addChar(raw[i], i);
      i++;
      continue;
    }
    // Backslash escape — CommonMark §6.1. A backslash before an ASCII
    // punctuation character makes that character literal (this subsumes the
    // GFM `\|`, the `\\` backslash-parity, and the `\*` / `\_` emphasis
    // suppression). A backslash before anything else (or end of input) is a
    // literal backslash.
    if (raw[i] === "\\") {
      const next = raw[i + 1];
      if (next !== undefined && ASCII_PUNCT.test(next)) {
        // Escape sequence: emit as a leaf with boundary spans so the partition
        // invariant holds and PR2 can dim the backslash marker separately.
        flushText();
        segments.push({
          kind: "leaf",
          leaf: {
            kind: "escape",
            marker: { from: i, to: i + 1 },
            char: { from: i + 1, to: i + 2 },
          },
          span: { from: i, to: i + 2 },
        });
        i += 2;
      } else {
        // Lone backslash — literal character in the text run.
        addChar("\\", i);
        i += 1;
      }
      continue;
    }
    // Code span — CommonMark §6.1. A backtick run of any length opens; it
    // closes on the next run of exactly the same length (backslashes inside
    // are literal, so the raw run index is the right closer set). With no
    // closer the WHOLE run is literal — peeling one backtick off it would let
    // its tail open a shorter span. Line endings count as spaces (§6.1 turns
    // them into spaces before stripping): one each side is stripped when both
    // are present and the content is not all spaces. The stripped characters
    // join the fences so every consumer reads the CommonMark content.
    if (raw[i] === "`") {
      const runEnd = backtickRunEnd(raw, i);
      const close = findCloser(runEnd - i, runEnd);
      if (close === -1) {
        for (let k = i; k < runEnd; k++) {
          addChar("`", k);
        }
        i = runEnd;
        continue;
      }
      const closeEnd = close + (runEnd - i);
      const content = raw.slice(runEnd, close);
      const lead = /^(?:\r\n|[ \r\n])/.exec(content)?.[0].length ?? 0;
      const trail = /(?:\r\n|[ \r\n])$/.exec(content)?.[0].length ?? 0;
      const padded = lead > 0 && trail > 0 && /[^ \r\n]/.test(content);
      const openTo = runEnd + (padded ? lead : 0);
      const closeFrom = close - (padded ? trail : 0);
      flushText();
      segments.push({
        kind: "leaf",
        leaf: {
          kind: "code",
          openFence: { from: i, to: openTo },
          content: { from: openTo, to: closeFrom },
          closeFence: { from: closeFrom, to: closeEnd },
        },
        span: { from: i, to: closeEnd },
      });
      i = closeEnd;
      continue;
    }
    // Emphasis delimiter run: `*` or `_`. Flanking is computed from the source
    // characters bounding the run (a string boundary counts as `edge`).
    if (raw[i] === "*" || raw[i] === "_") {
      const ch = raw[i] as "*" | "_";
      let runEnd = i + 1;
      while (runEnd < raw.length && raw[runEnd] === ch) {
        runEnd++;
      }
      const { canOpen, canClose } = flanking(
        ch,
        charBefore(raw, i, edge),
        charAfter(raw, runEnd, edge)
      );
      flushText();
      segments.push({ kind: "delim", ch, span: { from: i, to: runEnd }, canOpen, canClose });
      i = runEnd;
      continue;
    }
    // Strikethrough `~~` / highlight `==` delimiter runs. Modelled on the GFM
    // Strikethrough + highlight-mark.ts source rules: EXACTLY two delimiter chars
    // (a third rejects — mirrors Lezer's `char(pos + 2) === delim` guard, so
    // `~~~x` rescans and marks at [1,3)), flanking computed like `*`. Emitted as
    // a `delim` segment into the SAME stack as `*`/`_`, so resolveInline pairs
    // them into del/mark wraps that interleave with emphasis just as the editor's
    // parser does. A single `~`/`=` (or the odd char of a 3-run) falls through to
    // literal text; an unpaired run survives as its literal delimiter characters.
    if (raw[i] === "~" || raw[i] === "=") {
      const ch = raw[i] as "~" | "=";
      if (raw[i + 1] === ch && raw[i + 2] !== ch) {
        const { canOpen, canClose } = flanking(
          "*",
          charBefore(raw, i, edge),
          charAfter(raw, i + 2, edge)
        );
        flushText();
        segments.push({ kind: "delim", ch, span: { from: i, to: i + 2 }, canOpen, canClose });
        i += 2;
        continue;
      }
    }
    // Link / image opener: `![` or `[`, emitted as text until a `]` matches it.
    if (raw[i] === "[" || (raw[i] === "!" && raw[i + 1] === "[")) {
      const image = raw[i] === "!";
      const width = image ? 2 : 1;
      flushText();
      openers.push({ segIndex: segments.length, from: i, image });
      for (let k = i; k < i + width; k++) {
        addChar(raw[k], k);
      }
      i += width;
      continue;
    }
    // Link / image closer: `]` pops the nearest opener; with a `(dest)` after
    // it, the opener's text and the label's segments become one leaf.
    if (raw[i] === "]") {
      const opener = openers.pop();
      const at = openers.length; // the popped opener's stack index
      const active = opener !== undefined && (opener.image || at >= linkDeadBelow);
      linkDeadBelow = Math.min(linkDeadBelow, at);
      const link = active ? parseLinkTail(raw, i, parenCloseOf) : null;
      if (opener === undefined || link === null) {
        addChar("]", i);
        i++;
        continue;
      }
      const label: Span = { from: opener.from + (opener.image ? 2 : 1), to: i };
      const brackets = {
        openBracket: { from: label.from - 1, to: label.from },
        closeBracket: { from: i, to: i + 1 },
        openParen: { from: i + 1, to: i + 2 },
        dest: { from: i + 2, to: link.urlEnd },
        closeParen: { from: link.urlEnd, to: link.end },
        safeUrl: resolveDest(link.url),
      };
      flushText();
      const labelSegments = segments.splice(opener.segIndex);
      segments.push({
        kind: "leaf",
        leaf: opener.image
          ? {
              kind: "image",
              bang: { from: opener.from, to: opener.from + 1 },
              alt: label,
              ...brackets,
            }
          : {
              kind: "link",
              label,
              ...brackets,
              children: resolveInline(dropOpenerText(labelSegments, label.from)),
            },
        span: { from: opener.from, to: link.end },
      });
      if (!opener.image) {
        linkDeadBelow = at; // links do not nest: every earlier `[` is inert
      }
      i = link.end;
      continue;
    }
    // Autolink `<url>`, else raw HTML. Reached only outside raw HTML, so a `<`
    // inside it opens neither and never extends the inert range.
    if (raw[i] === "<") {
      AUTOLINK.lastIndex = i;
      if (AUTOLINK.test(raw)) {
        const closeAngle = AUTOLINK.lastIndex - 1;
        flushText();
        segments.push({
          kind: "leaf",
          leaf: {
            kind: "autolink",
            openAngle: { from: i, to: i + 1 },
            content: { from: i + 1, to: closeAngle },
            closeAngle: { from: closeAngle, to: closeAngle + 1 },
            safeUrl: resolveDest(raw.slice(i + 1, closeAngle)),
          },
          span: { from: i, to: closeAngle + 1 },
        });
        i = closeAngle + 1;
        continue;
      }
      // Raw HTML: literal source up to its end (see rawHtmlFinder).
      htmlInertTo = rawHtmlEnd(i);
    }
    addChar(raw[i], i);
    i++;
  }
  flushText();
  return segments;
}

// The label's segments, minus the opener's `[` that starts them. The opener is
// emitted as text right after a flush (see the opener arm), so the first segment
// is a text run starting at the `[`; any label text merged into it is kept.
function dropOpenerText(segments: Segment<CellLeaf>[], labelFrom: number): Segment<CellLeaf>[] {
  const first = segments[0];
  if (first?.kind !== "text" || first.span.from !== labelFrom - 1) {
    throw new Error("link label does not start with its opener text");
  }
  if (first.span.to === labelFrom) {
    return segments.slice(1);
  }
  return [
    { kind: "text", value: first.value.slice(1), span: { from: labelFrom, to: first.span.to } },
    ...segments.slice(1),
  ];
}

// Parse the IR from a raw cell string. The result is a lossless, DOM-free tree
// whose ordered leaf spans partition `raw` exactly (guaranteed by the tokenizer
// + resolveInline). PR2 uses this to map each span to a CodeMirror decoration.
export function parseCellInline(raw: string): Resolved<CellLeaf>[] {
  return resolveInline(tokenize(raw, CELL_EDGE));
}

// Parse a link label / image alt slice: the same parser, with the slice's two
// edges standing for the label's `[` and `]` in delimiter flanking.
function parseLabelInline(label: string): Resolved<CellLeaf>[] {
  return resolveInline(tokenize(label, LABEL_EDGE));
}

interface ParsedLink {
  url: string;
  /** Exclusive index of the `]` closing the label. */
  labelEnd: number;
  /** Exclusive index of the `)` closing the URL (= start of closeParen). */
  urlEnd: number;
  /** Exclusive index just past the closing `)`. */
  end: number;
}

// Parse the `(url)` after the label's closing `]` at `labelEnd`. Returns null
// if the shape is broken; url may be empty. URL parse honours
// CommonMark §6.6 balanced parentheses (error-handler re-review Conf 82):
// a `(` opens a depth that a `)` must close before the unescaped `)` at
// depth 0 terminates the URL. Backslash-escaped chars are pass-through.
// This unbreaks links like `[Rust](https://en.wikipedia.org/wiki/Rust_(programming_language))`.
//
// The walk is paren matching, so it records in `closeOf` (one map per
// `tokenize` call) every `(` it passes: its matching `)`, or -1 when the walk
// ends (whitespace, `<`, `>` or the end of the cell) with it still open. A
// destination opened at such a `(` would repeat that same walk, so it is
// answered from `closeOf` and many failed openers sharing one tail cost one walk.
function parseLinkTail(
  raw: string,
  labelEnd: number,
  closeOf: Map<number, number>
): ParsedLink | null {
  const open = labelEnd + 1;
  if (raw[open] !== "(") {
    return null;
  }
  let close = closeOf.get(open);
  if (close === undefined) {
    const opens = [open];
    let j = open + 1;
    while (j < raw.length && opens.length > 0) {
      const c = raw[j];
      if (c === " " || c === "\t" || c === "\n" || c === "<" || c === ">") {
        break;
      }
      if (c === "\\" && j + 1 < raw.length && ASCII_PUNCT.test(raw[j + 1])) {
        // Backslash escape — skip the escaped char so a `\)` does not close.
        // CommonMark §2.4: only ASCII punctuation is escapable; a backslash
        // before anything else (e.g. `\ `) is a literal backslash, so the
        // unescaped space then terminates the bare destination and this is
        // not a link — matching the shared GFM parser.
        j += 2;
        continue;
      }
      if (c === "(") {
        opens.push(j);
      } else if (c === ")") {
        closeOf.set(opens.pop() as number, j);
      }
      j++;
    }
    for (const o of opens) {
      closeOf.set(o, -1);
    }
    close = closeOf.get(open) as number;
  }
  if (close === -1) {
    return null;
  }
  return { url: raw.slice(open + 1, close), labelEnd, urlEnd: close, end: close + 1 };
}

// `String.fromCodePoint` THROWS on lone surrogates (U+D800–U+DFFF). A
// crafted `&#xD800;` in a cell would crash the whole widget build and
// blank ALL widgets in the doc (Codex re-review Conf 90). We reject
// surrogates and out-of-range codepoints; the raw entity stays literal.
function safeFromCodePoint(code: number, fallback: string): string {
  if (!Number.isFinite(code)) {
    return fallback;
  }
  if (code <= 0 || code > 0x10ffff) {
    return fallback;
  }
  if (code >= 0xd800 && code <= 0xdfff) {
    return fallback;
  }
  return String.fromCodePoint(code);
}

// ── CommonMark image-alt normalization ───────────────────────────────────────
// `<img alt>` and the blocked-image placeholder's `aria-label` need the
// CommonMark "string content" of the image label, NOT the raw source slice:
// backslash escapes resolved, character/entity references decoded, and inline
// formatting (emphasis, code, nested links/images, autolinks) flattened to its
// text. We reuse the cell inline IR parser (as `parseLabelInline`) — the same
// CommonMark §6.4 emphasis engine the table widget uses — and walk the IR to a
// string, rather than maintaining a second emphasis parser. Both the block
// image widget (`image/image-field.ts`) and the table-cell `<img>` renderer
// call `commonMarkAltText`, so block-image and table-cell-image alt stay in
// lockstep. Each caller first applies its own block-level preprocessing, the
// part inline parsing never sees: table/cell-render.ts unescapes a cell's `\|`
// to its pipe (GFM example 200 — inside a code span or autolink too), and
// image/image-field.ts drops each paragraph continuation line's leading
// indentation (CommonMark §4.8) from a multi-line label.

// Character/entity decode for DISPLAY text (alt), distinct from the URL-gate
// decoders: undecodable references stay LITERAL (NOT NUL) because alt is
// display text, never a security gate. Numeric references (decimal/hex) are
// decoded in full; named references cover a curated set of common display
// entities (the long tail is left to numeric refs, and an unknown named entity
// renders as its literal source — the safe, lossless choice for an alt
// attribute, never a full ~2125-entry HTML table). `&nbsp;` decodes to U+00A0
// (the real no-break space) to match what a CommonMark renderer produces.
const ALT_NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  copy: "©",
  reg: "®",
  trade: "™",
  mdash: "—",
  ndash: "–",
  hellip: "…",
};

function decodeAltEntities(s: string): string {
  return s.replace(
    /&(#[xX][0-9a-fA-F]+|#[0-9]+|[a-zA-Z][a-zA-Z0-9]*);/g,
    (match, entity: string) => {
      if (entity[0] === "#" && (entity[1] === "x" || entity[1] === "X")) {
        return safeFromCodePoint(Number.parseInt(entity.slice(2), 16), match);
      }
      if (entity[0] === "#") {
        return safeFromCodePoint(Number.parseInt(entity.slice(1), 10), match);
      }
      // Own-property check: a plain object inherits `constructor`, `toString`,
      // etc. from Object.prototype, so a bare `ALT_NAMED_ENTITIES[entity]` would
      // return those functions for `&constructor;` / `&toString;` and coerce
      // native source into the alt. Guarding keeps the "unknown entity stays
      // literal" invariant.
      return Object.hasOwn(ALT_NAMED_ENTITIES, entity) ? ALT_NAMED_ENTITIES[entity] : match;
    }
  );
}

// Walk the resolved inline IR to CommonMark string content. Text runs are
// entity-decoded; backslash escapes (already isolated as `escape` leaves by the
// tokenizer) contribute their literal char; code-span content is literal (no
// entity decode, per CommonMark); emphasis contributes its children flattened;
// nested links contribute their label's children, images their alt re-parsed;
// autolinks contribute their literal URL text.
function flattenInlineText(ir: Resolved<CellLeaf>[], raw: string, depth = 0): string {
  let out = "";
  for (const node of ir) {
    switch (node.kind) {
      case "text":
        out += decodeAltEntities(node.value);
        break;
      case "emphasis":
        // Past the nesting cap, emit the inert literal source of the whole
        // emphasis span (node.span covers openDelim..closeDelim) instead of
        // recursing — bounds this walker's recursion depth.
        out +=
          depth >= MAX_INLINE_NESTING_DEPTH
            ? raw.slice(node.span.from, node.span.to)
            : flattenInlineText(node.children, raw, depth + 1);
        break;
      case "leaf": {
        const leaf = node.leaf;
        switch (leaf.kind) {
          case "escape":
            out += raw.slice(leaf.char.from, leaf.char.to);
            break;
          case "code":
            // CommonMark §6.1: a line ending inside a code span is a space.
            out += raw.slice(leaf.content.from, leaf.content.to).replace(/\r\n|[\r\n]/g, " ");
            break;
          case "link":
            out +=
              depth >= MAX_INLINE_NESTING_DEPTH
                ? raw.slice(leaf.label.from, leaf.label.to)
                : flattenInlineText(leaf.children, raw, depth + 1);
            break;
          case "image":
            out += flattenNested(raw, leaf.alt, depth);
            break;
          case "autolink":
            out += raw.slice(leaf.content.from, leaf.content.to);
            break;
          default:
            assertNever(leaf);
        }
        break;
      }
      default:
        assertNever(node);
    }
  }
  return out;
}

// A nested image alt flattens by re-parsing its slice (the tokenizer keeps no
// alt segments). Alts nest (an image may hold links and images), so this
// re-entry spends the walker's depth budget: past MAX_INLINE_NESTING_DEPTH the
// slice stays inert literal source.
function flattenNested(raw: string, span: Span, depth: number): string {
  const slice = raw.slice(span.from, span.to);
  return depth >= MAX_INLINE_NESTING_DEPTH
    ? slice
    : flattenInlineText(parseLabelInline(slice), slice, depth + 1);
}

export function commonMarkAltText(raw: string): string {
  if (raw === "") {
    return "";
  }
  // Nested alts re-enter the parser through flattenNested, which shares
  // the walker's MAX_INLINE_NESTING_DEPTH budget with emphasis nesting, so the
  // total stack depth is bounded however deeply brackets nest.
  //
  // Defense in depth: the parser is bounded (iterative build + capped walker),
  // but ANY unforeseen throw must not blank the widget on seed — fall back to
  // the inert raw source, matching the module's fail-closed pattern.
  try {
    return flattenInlineText(parseLabelInline(raw), raw);
  } catch {
    return raw;
  }
}
