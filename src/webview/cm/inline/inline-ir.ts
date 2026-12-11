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
// code `` `code` ``, and CommonMark §6.1 backslash escapes — and emits
// emphasis `*`/`_` delimiter runs (with their §6.2 left/right-flanking flags)
// for `resolveInline`, which runs the full CommonMark §6.4 delimiter-stack
// algorithm (nesting, rule of 3, `***triple***` splitting).
//
// Every raw Markdown destination is FIRST decoded then gated via the SHARED
// `renderSafeMarkdownDestination` (cm-side wrapper over the canonical
// `decodeMarkdownDestination` + `renderSafeUrl`). Without the decode step,
// `javascript&#58;…` and `javascript\:…` look schemeless to `isAllowedUrl`'s
// regex, get classified as "relative", and ship as a live `<a href>` that the
// browser resolves back into a JS URL → XSS. Routing both this tokenizer and the
// block-image widget through the one shared function keeps the two render gates
// from drifting. The one exception is an email autolink, whose destination is
// a synthesized `mailto:` URL with a literal address: it takes the allowlist
// gate (`renderSafeUrl`) alone, via mailtoSafeUrl. The URL-safety verdict is
// computed here and carried in the IR leaf; renderReadonly (in cell-render.ts)
// only reads it.

import { renderSafeMarkdownDestination } from "../../../markdown/render-safe-markdown-destination.js";
import { type AllowlistedUrl, renderSafeUrl } from "../../../markdown/url-allowlist.js";
import { type Resolved, resolveInline, type Segment, type Span } from "./inline-emphasis.js";

// Per-construct IR leaf type. Each leaf carries source-position spans for
// every syntactic boundary so PR2 can dim punctuation characters independently.
// No leaf stores literal text — renderReadonly derives strings by slicing `raw`.
export type CellLeaf =
  | { kind: "escape"; marker: Span; char: Span }
  | { kind: "code"; openFence: Span; content: Span; closeFence: Span }
  | {
      kind: "link";
      openBracket: Span;
      label: Span;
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

// Maximum emphasis-nesting depth the display walkers (renderReadonly in
// cell-render.ts, flattenInlineText below) descend before falling back to inert
// literal source text. Generous headroom over any real Markdown (real nesting
// is ≤ ~3) yet far below the ~10k JS call-stack limit, so a crafted deep nest
// (`*…a…*`, depth O(input length)) renders literal instead of overflowing the
// stack. `toResolved` (inline-emphasis.ts) is iterative and needs no cap; this
// bounds only the recursive DOM/string walkers that consume its tree. Lives
// here (not the generic engine) because the cap is a display-walker policy, and
// cell-render.ts already imports from this module.
export const MAX_INLINE_NESTING_DEPTH = 100;

// Single chokepoint for the decode → gate pipeline. Every raw Markdown link /
// image / URI-autolink destination passes through here (an email autolink's
// synthesized `mailto:` takes mailtoSafeUrl below), which routes to the SHARED
// renderSafeMarkdownDestination so the table-cell render-gate cannot drift
// from the block-image render-gate (image/image-field.ts): the same decode
// (so `javascript&#58;…` / `javascript\:…` resolve to `javascript:…`) and the
// same allowlist gate. Returns the safe URL string or null when not allowed.
function resolveDest(rawDest: string): AllowlistedUrl | null {
  const safe = renderSafeMarkdownDestination(rawDest);
  return safe.kind === "safe" ? safe.url : null;
}

// The gate for the one destination that is NOT raw Markdown: an email
// autolink's synthesized `mailto:` + address. The address is literal
// (commonmark.js), so the Markdown decode must not run — it would turn `&#65`
// into `A` — and the matcher's character set admits no scheme-changing text, so
// the allowlist gate (`renderSafeUrl`) alone suffices. A live link exists only
// when the href reaches the mail handler unchanged, which a `#`, `?`, `%` or `/`
// in the address cannot: raw, `new URL` (the opener's split) cuts the recipient
// into a fragment or query or normalizes `/./`; percent-encoded, the host's
// mailto handoff encodes it again (TODO REV-20261120-01). Such an address
// returns null and renders as inert text instead of linking the wrong recipient.
function mailtoSafeUrl(address: string): AllowlistedUrl | null {
  if (/[#?%/]/.test(address)) {
    return null;
  }
  const safe = renderSafeUrl(`mailto:${address}`);
  return safe.kind === "safe" ? safe.url : null;
}

// CommonMark "Unicode whitespace character": Unicode Zs (which includes the
// regular space U+0020) plus tab, LF, FF, CR. Deliberately NOT JS `\s`, which
// also matches vertical tab (U+000B), BOM (U+FEFF), and Zl/Zp — none of which
// CommonMark treats as whitespace (they would wrongly disqualify a flanking
// run). String start/end count as whitespace (the " " sentinel from charAfter
// / charBefore is in Zs).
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

// Autolink matcher: `match(s, i)` returns the autolink opened at `i` (a `<`)
// — the index of its closing `>`, and for an email autolink its address — or
// null. CommonMark §6.5 shapes: a URI autolink (a scheme of 2–32 characters,
// then any code units above U+0020 except `<` and `>` — CommonMark's
// `[^<>\x00-\x20]*`, written as ranges to keep control characters out of the
// regex) or an email autolink. The sticky match stops at the first
// disqualifying character, so a run of `<` costs O(1) each instead of a suffix
// search for `>`. Shared by `tokenize` and the label scan so both step over the
// same autolinks.
//
// `cellPipes`: in a GFM table cell `\|` is the cell's pipe before inline
// parsing (GFM example 200), so the cell matcher also admits `\|` in an email
// local part (a URI body already admits it), and the returned `body` — the text
// between the angles — has each `\|` unescaped. The raw source keeps its
// offsets.
type AutolinkMatch = (
  s: string,
  i: number
) => { close: number; body: string; email: boolean } | null;
function autolinkMatcher(cellPipes: boolean): AutolinkMatch {
  const local = `(?:[a-z0-9.!#$%&'*+/=?^_\`{|}~-]${cellPipes ? "|\\\\\\|" : ""})+`;
  const label = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
  const re = new RegExp(
    `<(?:[a-z][a-z0-9+.-]{1,31}:[!-;=?-\\uffff]*|(${local}@${label}(?:\\.${label})*))>`,
    "iy"
  );
  return (s, i) => {
    re.lastIndex = i;
    const m = re.exec(s);
    if (m === null) {
      return null;
    }
    const body = s.slice(i + 1, re.lastIndex - 1);
    return {
      close: re.lastIndex - 1,
      body: cellPipes ? body.replaceAll("\\|", "|") : body,
      email: m[1] !== undefined,
    };
  };
}
const matchAutolink = autolinkMatcher(false);
const matchCellAutolink = autolinkMatcher(true);

// Inline link/image parser: `find(open)` parses `[label](dest)` whose `[` is at
// `open`, or returns null. A `]` belongs to the NEAREST open `[` (CommonMark
// §6.3), so the label closes at `open`'s matching `]`: brackets nest, and a
// label may hold a balanced `[…]` (a linked image `[![alt](src)](href)` among
// them). Code spans, backslash escapes and autolinks bind tighter than link
// brackets (§6.1, §6.3, §6.5), so the bracket walk steps over them exactly as
// `tokenize` does — sharing its `findBacktick` closer lookup and `autolinkAt` —
// and a code span or autolink whose end lies past every `]` swallows the
// would-be link. The destination is then parsed by `parseLinkTail`.
//
// The walk is bracket matching, so it records in `closeOf` every `[` it passes:
// its matching `]`, or -1 when the cell ends with it still open. IN STEP:
// `tokenize` only ever jumps over these same atoms (or single characters /
// delimiter runs the walk passes through), so every `[` it later stands on
// inside a walked stretch is already in `closeOf` and is answered without a new
// walk — each part of the cell is walked once. Adding a construct to `tokenize`
// that jumps over a bracket the walk can see, or lands mid-atom, breaks this —
// teach the walk the same jump.
function linkFinder(
  s: string,
  findBacktick: (length: number, from: number) => number,
  autolinkAt: AutolinkMatch
): (open: number) => ParsedLink | null {
  const closeOf = new Map<number, number>();
  const parenCloseOf = new Map<number, number>(); // see parseLinkTail
  return (open) => {
    let close = closeOf.get(open);
    if (close === undefined) {
      const opens = [open];
      let j = open + 1;
      while (j < s.length && opens.length > 0) {
        if (s[j] === "\\" && ASCII_PUNCT.test(s[j + 1] ?? "")) {
          j += 2;
        } else if (s[j] === "`") {
          const runEnd = backtickRunEnd(s, j);
          const closer = findBacktick(runEnd - j, runEnd);
          j = closer === -1 ? runEnd : closer + (runEnd - j);
        } else {
          if (s[j] === "[") {
            opens.push(j);
          } else if (s[j] === "]") {
            closeOf.set(opens.pop() as number, j);
          }
          const autolink = s[j] === "<" ? autolinkAt(s, j) : null;
          j = (autolink?.close ?? j) + 1;
        }
      }
      for (const o of opens) {
        closeOf.set(o, -1);
      }
      close = closeOf.get(open) as number;
    }
    return close === -1 ? null : parseLinkTail(s, close, parenCloseOf);
  };
}

// The full code point (1–2 UTF-16 units) immediately before / after a
// delimiter run. Returning whole code points — not raw `raw[i]` units — keeps
// an astral character adjacent to a run from being read as a lone surrogate,
// which `isPunct` / `isWhitespace` would misclassify. A space sentinel marks
// the line boundary (start / end of input count as whitespace).
function charBefore(s: string, i: number): string {
  if (i <= 0) {
    return " ";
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
function charAfter(s: string, i: number): string {
  if (i >= s.length) {
    return " ";
  }
  return String.fromCodePoint(s.codePointAt(i) as number);
}

// CommonMark delimiter-run flanking. `before`/`after` are the bounding code
// points (a space sentinel at string start/end). The `_` branch enforces the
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

// Tokenize a cell's raw Markdown into a flat segment list. Links / images /
// autolinks / code spans / backslash escapes are resolved here (with the
// URL-safety gate intact); `*`/`_` emphasis runs become delimiter segments
// for `resolveInline`. Inline constructs bind tighter than emphasis, so their
// inner `*`/`_` never enter the delimiter stack — they are owned by the
// resolved leaf node.
//
// Output is Segment<CellLeaf>[] — a DOM-free IR. Each leaf carries its
// boundary spans and the pre-computed URL-safety verdict; renderReadonly
// drives the DOM from it without re-running the security gate.
function tokenize(raw: string, autolinkAt: AutolinkMatch): Segment<CellLeaf>[] {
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
  const findLink = linkFinder(raw, findCloser, autolinkAt);
  let i = 0;
  while (i < raw.length) {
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
    // characters bounding the run (string boundaries count as whitespace).
    if (raw[i] === "*" || raw[i] === "_") {
      const ch = raw[i] as "*" | "_";
      let runEnd = i + 1;
      while (runEnd < raw.length && raw[runEnd] === ch) {
        runEnd++;
      }
      const { canOpen, canClose } = flanking(ch, charBefore(raw, i), charAfter(raw, runEnd));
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
        const { canOpen, canClose } = flanking("*", charBefore(raw, i), charAfter(raw, i + 2));
        flushText();
        segments.push({ kind: "delim", ch, span: { from: i, to: i + 2 }, canOpen, canClose });
        i += 2;
        continue;
      }
    }
    // Inline image: ![alt](url)
    if (raw[i] === "!" && raw[i + 1] === "[") {
      const img = findLink(i + 1);
      if (img !== null) {
        const safeUrl = resolveDest(img.url);
        // `[` at i+1, img.labelEnd = index of `]`, url from labelEnd+2,
        // img.end = past the `)`
        const bangSpan: Span = { from: i, to: i + 1 };
        const openBracket: Span = { from: i + 1, to: i + 2 };
        const labelSpan: Span = { from: i + 2, to: img.labelEnd };
        const closeBracket: Span = { from: img.labelEnd, to: img.labelEnd + 1 };
        const openParen: Span = { from: img.labelEnd + 1, to: img.labelEnd + 2 };
        const destSpan: Span = { from: img.labelEnd + 2, to: img.urlEnd };
        const closeParen: Span = { from: img.urlEnd, to: img.end };
        flushText();
        segments.push({
          kind: "leaf",
          leaf: {
            kind: "image",
            bang: bangSpan,
            openBracket,
            alt: labelSpan,
            closeBracket,
            openParen,
            dest: destSpan,
            closeParen,
            safeUrl,
          },
          span: { from: i, to: img.end },
        });
        i = img.end;
        continue;
      }
    }
    // Inline link: [text](url)
    if (raw[i] === "[") {
      const link = findLink(i);
      if (link !== null) {
        const safeUrl = resolveDest(link.url);
        const openBracket: Span = { from: i, to: i + 1 };
        const labelSpan: Span = { from: i + 1, to: link.labelEnd };
        const closeBracket: Span = { from: link.labelEnd, to: link.labelEnd + 1 };
        const openParen: Span = { from: link.labelEnd + 1, to: link.labelEnd + 2 };
        const destSpan: Span = { from: link.labelEnd + 2, to: link.urlEnd };
        const closeParen: Span = { from: link.urlEnd, to: link.end };
        flushText();
        segments.push({
          kind: "leaf",
          leaf: {
            kind: "link",
            openBracket,
            label: labelSpan,
            closeBracket,
            openParen,
            dest: destSpan,
            closeParen,
            safeUrl,
          },
          span: { from: i, to: link.end },
        });
        i = link.end;
        continue;
      }
    }
    // Autolink: <url>
    const autolink = raw[i] === "<" ? autolinkAt(raw, i) : null;
    if (autolink !== null) {
      const closeAngle = autolink.close;
      // The gate trims its input, so a body with edge whitespace (a trailing
      // U+00A0, say) would open a URL other than the one shown: inert instead.
      let safeUrl: AllowlistedUrl | null = null;
      if (autolink.email) {
        safeUrl = mailtoSafeUrl(autolink.body);
      } else if (autolink.body.trim() === autolink.body) {
        safeUrl = resolveDest(autolink.body);
      }
      flushText();
      segments.push({
        kind: "leaf",
        leaf: {
          kind: "autolink",
          openAngle: { from: i, to: i + 1 },
          content: { from: i + 1, to: closeAngle },
          closeAngle: { from: closeAngle, to: closeAngle + 1 },
          safeUrl,
        },
        span: { from: i, to: closeAngle + 1 },
      });
      i = closeAngle + 1;
      continue;
    }
    addChar(raw[i], i);
    i++;
  }
  flushText();
  return segments;
}

// Parse the IR from a raw string. The result is a lossless, DOM-free tree
// whose ordered leaf spans partition `raw` exactly (guaranteed by the tokenizer
// + resolveInline). PR2 uses this to map each span to a CodeMirror decoration.
// `cellPipes`: `raw` is a GFM table cell, whose `\|` is a pipe (see
// autolinkMatcher). The table renderer passes true; image alt text (already
// pipe-unescaped by a cell caller, or block-level) uses the default.
export function parseCellInline(raw: string, cellPipes = false): Resolved<CellLeaf>[] {
  return resolveInline(tokenize(raw, cellPipes ? matchCellAutolink : matchAutolink));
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
// The walk is bracket matching, so it records in `closeOf` every `(` it passes:
// its matching `)`, or -1 when the walk ends (whitespace, `<`, `>` or the end of
// the cell) with it still open. A destination opened at such a `(` is exactly
// that `(`'s match — the walk from it is the same in-step walk (an escape pair
// never straddles a `(` that follows `]`) — so a later opener whose `(` was
// already passed is answered from `closeOf`, and the cell is walked once.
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
// text. We reuse the cell inline IR parser (`parseCellInline`) — the same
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
// nested links/images contribute their label/alt flattened recursively;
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
            out += flattenNested(raw, leaf.label, depth);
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

// A nested link label / image alt flattens by re-parsing its slice. Labels nest
// (brackets match, see linkFinder), so this re-entry shares the walker's depth
// budget: past MAX_INLINE_NESTING_DEPTH the slice stays inert literal source.
function flattenNested(raw: string, span: Span, depth: number): string {
  const slice = raw.slice(span.from, span.to);
  return depth >= MAX_INLINE_NESTING_DEPTH
    ? slice
    : flattenInlineText(parseCellInline(slice), slice, depth + 1);
}

export function commonMarkAltText(raw: string): string {
  if (raw === "") {
    return "";
  }
  // Nested labels / alts re-enter the parser through flattenNested, which shares
  // the walker's MAX_INLINE_NESTING_DEPTH budget with emphasis nesting, so the
  // total stack depth is bounded however deeply brackets nest.
  //
  // Defense in depth: the parser is bounded (iterative build + capped walker),
  // but ANY unforeseen throw must not blank the widget on seed — fall back to
  // the inert raw source, matching the module's fail-closed pattern.
  try {
    return flattenInlineText(parseCellInline(raw), raw);
  } catch {
    return raw;
  }
}
