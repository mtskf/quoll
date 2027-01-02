// Render a GFM table cell's raw Markdown to a flat list of DOM nodes for the
// readonly table widget. The DOM-free half of the pipeline — the CommonMark
// inline tokenizer + IR (`parseCellInline` → `Resolved<CellLeaf>[]`) — lives in
// the neutral `cm/inline/` module; this file drives that IR to DOM:
//
//   parseCellInline(raw) → Resolved<CellLeaf>[]   [inline/inline-ir.ts]
//     → renderReadonly(ir, raw) → Node[] + CellSourceMap
//
// The walker emits, in the SAME pass, a rendered-text → source-run map
// (cell-source-map.ts) — because only this file knows which IR spans actually
// become rendered text (a live link renders only its label, an inert one its
// whole source slice, a live image no text at all). That makes the renderer the
// mapping authority for drag selection; re-deriving the map at gesture time
// would duplicate the live-vs-inert security decisions below in a second walker
// free to drift from this one. `renderCellInto` is the only supported way to
// fill a cell, so a call site cannot append nodes without registering the map
// that describes them.
//
// The C4a orchestrator drops its reveal spans inside the widget range via the
// `quollBlockReplaceZones` facet, so the widget owns the rendering for these
// constructs WITHOUT a coloured reveal highlight bleeding in.
//
// The URL-safety verdict for every link / image / autolink is computed in the
// tokenizer (inline/inline-ir.ts, via the SHARED
// `renderSafeMarkdownDestination`) and carried in the IR leaf; renderReadonly
// only reads it. Blocked URLs render as inert text identical to the source
// slice (no live `<a>`, no `<img>`).
//
// Image srcs take ONE extra render-time step: a relative destination is
// resolved against the document's resource base and directory-contained via
// the SHARED resolveAgainstBase (image/resource-base.ts) — the same gate the
// block-image widget uses — so a `../` (or `..%2f`) table-cell image renders
// inert instead of escaping the document folder. Links/autolinks need no
// resolve: a relative <a href> never auto-fetches and the click guard blocks
// native click navigation.

import { decodeMarkdownDestination } from "../../../markdown/url-decode.js";
import { MAX_HREF_LENGTH } from "../../../shared/protocol.js";
import { t } from "../../l10n.js";
import { resolveAgainstBase } from "../image/resource-base.js";
import type { Resolved, Span } from "../inline/inline-emphasis.js";
import {
  assertNever,
  type CellLeaf,
  commonMarkAltText,
  MAX_INLINE_NESTING_DEPTH,
  parseCellInline,
} from "../inline/inline-ir.js";
import { classifyLinkTarget } from "../link-target.js";
import {
  asCellSourceOffset,
  type CellSourceMap,
  type CellSourceRun,
  setCellSourceMap,
} from "./cell-source-map.js";

const IS_MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.platform);
const LINK_TOOLTIP = IS_MAC ? t("Cmd+click to open") : t("Ctrl+click to open");
const anchorDestinations = new WeakMap<HTMLAnchorElement, string>();

export function anchorDestination(a: HTMLAnchorElement): string | null {
  return anchorDestinations.get(a) ?? null;
}

function attachLinkClickGuard(
  a: HTMLAnchorElement,
  destination: string,
  signal: AbortSignal
): void {
  anchorDestinations.set(a, destination);
  const { kind } = classifyLinkTarget(destination);
  // A tooltip on #missing would advertise a dead click. A render-time heading
  // lookup would go stale because heading edits do not re-render the widget.
  if (kind === "external" || kind === "workspace") {
    a.title = LINK_TOOLTIP;
  }
  // ALWAYS cancel native navigation, modifier or not, and let the click bubble.
  // The widget root routes a Cmd/Ctrl-click through the shared opener (the host
  // re-validates the URL; the native anchor handler would not) and places the
  // cell caret otherwise. Cancelling unconditionally means a failed or missing
  // opener can only yield a caret move, never an un-validated native open.
  a.addEventListener(
    "click",
    (event) => {
      event.preventDefault();
    },
    { signal }
  );
  // Middle-click activation rides `auxclick` + the browser's native "open in
  // new tab" default — it never fires `click`, so it would bypass the shared
  // opener and the host re-validation. Do not assume the webview sandbox blocks
  // it: LEARNING.md's 2026-06-15 entry records a sandbox-will-neutralise-it
  // prediction on this webview that turned out wrong. Cancel every `auxclick`
  // (button-agnostic: narrowing to button 1 would reopen it for back/forward).
  a.addEventListener(
    "auxclick",
    (event) => {
      event.preventDefault();
    },
    { signal }
  );
  // Right-click's native "Open Link" (context menu) is a sibling native gesture
  // that, like middle-click, bypasses the click-only guard and would navigate
  // using the live href without the host round-trip. It is deliberately NOT
  // suppressed here. UNVERIFIED, DO NOT RELY ON: in a plain browser the native
  // menu opens the href directly; whether the VS Code webview's iframe sandbox
  // (no `allow-popups`) also blocks this specific gesture has not been smoke-
  // tested here. .claude/docs/LEARNING.md's 2026-06-15 entry is a cautionary
  // precedent, not corroboration of the `allow-popups` claim itself: a plain
  // `<a href>` click on this same webview was predicted to be neutralised by
  // the CSP sandbox but a built-in VS Code handler forwarded it externally
  // anyway — so this guard does not assume the sandbox saves us either
  // way. We must not blanket-preventDefault `contextmenu`: that also cancels
  // keyboard-invoked menus (Shift+F10 / Menu key), stripping Copy / Open Link
  // from keyboard users with no accessible replacement (an a11y regression), and
  // replacing the native menu with our own is a larger, separate change.
  //
  // Instead the bypass is closed at its ROOT by `renderableHref`: every live
  // `<a href>` is allowlist-safe and within MAX_HREF_LENGTH. Native gestures
  // use that trimmed render value, while modifier clicks use the stored
  // destination. No `contextmenu` handler is attached.
}

// Gate a tokenizer URL verdict into a href that is safe to expose as a LIVE
// `<a href>`. `leaf.safeUrl` already carries the allowlist verdict; the only
// other thing the host `open-external` sink enforces is the MAX_HREF_LENGTH
// cap, so apply it HERE — at the single point that turns a URL into a live
// link. An over-cap URL returns null → rendered inert (source text), exactly
// like a non-allowlisted URL. Consolidating the cap here (rather than in the
// click guard) is what closes the native-gesture bypasses — right-click "Open
// Link", middle-click, drag — that never run the click guard: an over-length
// URL simply never becomes a live href for them to act on.
function renderableHref(safeUrl: string | null): string | null {
  return safeUrl !== null && safeUrl.length <= MAX_HREF_LENGTH ? safeUrl : null;
}

/** Mutable during the walk (`outerTo` grows as nested emphasis closers
 *  accumulate outward). The map's `readonly CellSourceRun[]` is a VIEW, not a
 *  freeze: `renderCellWithMap` publishes this very array, so the guarantee
 *  rests on the context dying with the call. A `RenderContext` hoisted across a
 *  row's cells (the obvious allocation cut) would mutate maps already
 *  registered for earlier cells, with no type error — do not hoist it. */
type MutableRun = { -readonly [K in keyof CellSourceRun]: CellSourceRun[K] };

/** One per `renderCellWithMap` call, shared across the whole recursion so the
 *  rendered cursor and the pending markup are global to the cell rather than
 *  per emphasis level. */
interface RenderContext {
  /** Rendered characters emitted so far. No run stores this: it exists so the
   *  walk can check, once it ends, that the runs tile the emitted text. */
  cursor: number;
  runs: MutableRun[];
  /** Opener markup waiting for the run it belongs to (`**` before its text,
   *  `[` before a label, a `\` before its escaped char). `null` = none pending. */
  pendingOpen: number | null;
  /** Source that renders NO text has passed since the last run. This is what
   *  keeps a boundary from claiming to be exact across an invisible construct:
   *  it both suppresses the pending opener (that markup is not this run's) and
   *  blocks the closer extension in `renderWrapped` (emphasis wrappers and link
   *  labels). */
  sawSkipped: boolean;
}

function newRenderContext(): RenderContext {
  return { cursor: 0, runs: [], pendingOpen: null, sawSkipped: false };
}

/** The ONLY thing that appends a run or advances the rendered cursor DURING THE
 *  WALK, so every arm below states its source spans and nothing else has to
 *  keep the cursor in step with the DOM it emits. (`renderCellSafely`'s
 *  fallback map is minted outside the walk — see there.)
 *
 *  `[from, to)` are the source characters that render VERBATIM; `outerTo` is
 *  where the construct owning them ends (its closing markup included). */
function emitRun(ctx: RenderContext, from: number, to: number, outerTo: number): void {
  if (from === to) {
    // A construct that renders zero characters (`[](https://…)` → `<a></a>`).
    // Emitting it would put two runs at the same rendered index and make the
    // boundary lookup ambiguous; recording it as skipped is both correct and
    // what stops a later run from claiming this construct's markup.
    ctx.sawSkipped = true;
    return;
  }
  // The walk works in ONE space (the inline IR's cell-relative source spans),
  // so this push is the single place it enters the map's branded space —
  // branding `emitRun`'s parameters instead would add a mint to every caller
  // without separating two spaces that were never mixed.
  ctx.runs.push({
    from: asCellSourceOffset(from),
    to: asCellSourceOffset(to),
    // Invisible source between the pending opener and this run means the opener
    // is not ours — it belongs to whatever rendered nothing in between.
    outerFrom: asCellSourceOffset(ctx.sawSkipped ? from : (ctx.pendingOpen ?? from)),
    outerTo: asCellSourceOffset(outerTo),
  });
  ctx.cursor += to - from;
  ctx.pendingOpen = null;
  ctx.sawSkipped = false;
}

/** Emit the runs for `raw[from, to)` rendered with each `\|` shown as its pipe
 *  (GFM tables: `\|` is the cell's pipe before inline parsing, so also inside a
 *  code span — spec example 200 — or an autolink), and return that text. Only
 *  the `|` renders and its `\` is an opener, as for an escape leaf. Each piece
 *  before an escape ends at that escape; only the last piece's outer span
 *  reaches `outerTo`. Each `\|` search runs over this slice only, and callers'
 *  slices are disjoint, so the searches are linear in their combined length. */
function emitPipeUnescaped(
  ctx: RenderContext,
  raw: string,
  from: number,
  to: number,
  outerTo: number
): string {
  const content = raw.slice(from, to);
  let start = 0;
  for (let k = content.indexOf("\\|"); k !== -1; k = content.indexOf("\\|", start)) {
    if (k > start) {
      emitRun(ctx, from + start, from + k, from + k);
    }
    ctx.pendingOpen ??= from + k;
    start = k + 1; // the `|` renders verbatim with the next piece
  }
  emitRun(ctx, from + start, to, outerTo);
  return content.replaceAll("\\|", "|");
}

// Walk a Resolved<CellLeaf>[] and emit DOM nodes. A pending text buffer merges
// adjacent text values, escape unescaped chars, and inert-construct source
// slices into a single Text node (preserving the single-text-node topology that
// the renderReadonly topology tests pin). Flushed before every element node.
// Wrappers — emphasis and a live link — render their children into their own
// element (a link's label children into its `<a>`).
//
// `ctx` collects the source-run map alongside the DOM. It is threaded rather
// than rebuilt per level because a run's outer span can be extended by an
// ANCESTOR wrapper (`***x***` → one run whose outer span is both delimiter
// pairs; `[**b**](u)` → the `b` run's outer span reaches the link's `)`), which
// only a shared run list can express.
function renderReadonly(
  ir: Resolved<CellLeaf>[],
  raw: string,
  resourceBase: string,
  depth: number,
  ctx: RenderContext,
  signal: AbortSignal,
  inLink = false
): Node[] {
  const out: Node[] = [];
  let pendingText = "";

  const flushPending = (): void => {
    if (pendingText.length > 0) {
      out.push(document.createTextNode(pendingText));
      pendingText = "";
    }
  };

  /** A construct rendered INERT: its whole source slice becomes text (a blocked
   *  or over-cap URL, an emphasis or link past the nesting cap), so the run is the whole
   *  span and there is no markup for it to own. No flushPending() — we emit no
   *  element, so the slice merges with adjacent text, which is the
   *  single-text-node topology the renderReadonly topology tests pin. */
  const renderInertSource = (span: Span): void => {
    ctx.pendingOpen ??= span.from;
    emitRun(ctx, span.from, span.to, span.to);
    pendingText += raw.slice(span.from, span.to);
  };

  /** Render `children` into `el` as the content of the construct spanning
   *  `span`, whose opening markup is `span.from` and closing markup ends at
   *  `span.to` (an emphasis wrapper, a link label). The caller has checked the
   *  depth cap. */
  const renderWrapped = (
    el: HTMLElement,
    children: Resolved<CellLeaf>[],
    span: Span,
    childInLink: boolean
  ): void => {
    flushPending();
    // SET-IF-EMPTY, never overwrite: an already-pending OUTER opener wins,
    // so `***x***` and `**_b_**` reach `outerFrom: 0`. Overwriting here
    // would orphan the outer `**` — a boundary at `x` would expand only
    // over the inner delimiters and the selection would no longer
    // round-trip.
    ctx.pendingOpen ??= span.from;
    const runsBefore = ctx.runs.length;
    for (const child of renderReadonly(
      children,
      raw,
      resourceBase,
      depth + 1,
      ctx,
      signal,
      childInLink
    )) {
      el.appendChild(child);
    }
    // Runs only ever grow, so this is "the wrapper's subtree rendered text".
    const emittedText = ctx.runs.length > runsBefore;
    if (emittedText && !ctx.sawSkipped) {
      // The wrapper emitted text and nothing invisible follows it, so its
      // closing markup belongs to the LAST run. `max` because nested
      // closers accumulate outward — em first, then strong. The
      // `!sawSkipped` guard is what keeps a trailing invisible construct
      // (`**a![i](p)**`) from being swallowed into the left run's closers:
      // extending there would make a boundary that straddles the image look
      // exact instead of falling back to the whole-cell snap.
      const last = ctx.runs[ctx.runs.length - 1];
      last.outerTo = asCellSourceOffset(Math.max(last.outerTo, span.to));
    } else if (!emittedText) {
      // The wrapper rendered nothing (`*![i](p)* a` — the trailing SPACE is
      // load-bearing: with `a` straight after the closer the delimiter run
      // is not right-flanking, no wrapper forms at all, and this arm is
      // never reached; or an empty / image-only link label). Drop the
      // pending opener so its markup is never attributed to a later,
      // unrelated run, and record the skip so the next run keeps its own
      // outer span.
      ctx.pendingOpen = null;
      ctx.sawSkipped = true;
    }
    out.push(el);
  };

  for (const node of ir) {
    switch (node.kind) {
      case "text":
        emitRun(ctx, node.span.from, node.span.to, node.span.to);
        // Slice `raw` rather than trusting `node.value`: the run's LENGTH comes
        // from `node.span`, so the rendered characters must come from the same
        // span or the cursor desynchronises from the DOM. The two are kept in
        // step BY HAND upstream (inline-emphasis.ts trims `value` and `span`
        // together), and a drift there would not be caught by cell-point.ts's
        // staleness check — `renderedText` is read back off the DOM, so it
        // would agree with the DOM while disagreeing with the runs.
        pendingText += raw.slice(node.span.from, node.span.to);
        break;
      case "leaf": {
        const leaf = node.leaf;
        switch (leaf.kind) {
          case "escape":
            // Merge the unescaped char into the pending-text buffer. The `\` is
            // an opener: a boundary at the rendered char expands over it, so
            // selecting the char yields the escape sequence that produces it.
            ctx.pendingOpen ??= node.span.from;
            emitRun(ctx, leaf.char.from, leaf.char.to, node.span.to);
            pendingText += raw.slice(leaf.char.from, leaf.char.to);
            break;
          case "code": {
            flushPending();
            ctx.pendingOpen ??= node.span.from;
            // A cell's `\|` renders as its pipe even inside a code span.
            const el = document.createElement("code");
            el.textContent = emitPipeUnescaped(
              ctx,
              raw,
              leaf.content.from,
              leaf.content.to,
              node.span.to
            );
            out.push(el);
            break;
          }
          case "link": {
            const href = renderableHref(leaf.safeUrl);
            // Unsafe or over-cap URL — render the full source slice inert, so
            // no native gesture can open it. Past the nesting cap the label is
            // not walked, so the link renders as its source too.
            if (href === null || depth >= MAX_INLINE_NESTING_DEPTH) {
              renderInertSource(node.span);
              break;
            }
            // Only the LABEL renders, as its own inline content (a linked
            // image's `<img>`, a `**b**` label's `<strong>`); `[` opens and
            // `](url)` closes. A tokenizer link never holds another link.
            const a = document.createElement("a");
            a.href = href;
            a.rel = "noopener noreferrer";
            const destination = decodeMarkdownDestination(raw.slice(leaf.dest.from, leaf.dest.to));
            attachLinkClickGuard(a, destination, signal);
            renderWrapped(a, leaf.children, node.span, true);
            break;
          }
          case "image": {
            // Allowlist verdict (leaf.safeUrl) is computed in the tokenizer;
            // the base resolve happens HERE because the resource base is a
            // render-time input, not a property of the cell source. Relative
            // srcs resolve against the document base and must stay inside its
            // directory (resolveAgainstBase → resolveTrustedResourceUrl),
            // matching the block-image widget. Fail-closed: no base / escape
            // / resolve failure → inert source text.
            const src =
              leaf.safeUrl !== null ? resolveAgainstBase(leaf.safeUrl, resourceBase) : null;
            if (src !== null) {
              flushPending();
              // A LIVE image renders no text at all (the alt is an attribute,
              // not textContent), so it emits no run — only the skipped flag,
              // which is what makes a boundary beside it answer "no exact
              // mapping" instead of silently landing on one side of it.
              ctx.sawSkipped = true;
              const el = document.createElement("img");
              el.src = src;
              // The cell's `\|` is a pipe before inline parsing (GFM example
              // 200), inside a code span too — the block-image alt keeps it.
              el.alt = commonMarkAltText(
                raw.slice(leaf.alt.from, leaf.alt.to).replaceAll("\\|", "|")
              );
              out.push(el);
            } else {
              renderInertSource(node.span);
            }
            break;
          }
          case "autolink": {
            const href = renderableHref(leaf.safeUrl);
            if (href === null) {
              // Refused or over-cap URL — the whole source slice, brackets
              // included, inside a link label as anywhere else.
              renderInertSource(node.span);
            } else if (inLink) {
              // Links do not nest: inside a link label an autolink shows its
              // URL as plain text of the outer <a>, not as a second anchor
              // whose click would compete with the outer link's. `<` opens
              // and `>` closes, as for a live autolink; a cell's `\|` is its pipe.
              ctx.pendingOpen ??= node.span.from;
              pendingText += emitPipeUnescaped(
                ctx,
                raw,
                leaf.content.from,
                leaf.content.to,
                node.span.to
              );
            } else {
              flushPending();
              // Only the URL text between `<` and `>` renders, a cell's `\|`
              // as its pipe.
              ctx.pendingOpen ??= node.span.from;
              const a = document.createElement("a");
              a.href = href;
              a.rel = "noopener noreferrer";
              a.textContent = emitPipeUnescaped(
                ctx,
                raw,
                leaf.content.from,
                leaf.content.to,
                node.span.to
              );
              // The prose opener handles inline links only. Autolinks use the safe href.
              attachLinkClickGuard(a, href, signal);
              out.push(a);
            }
            break;
          }
          default:
            assertNever(leaf);
        }
        break;
      }
      case "emphasis": {
        // Delimiter-run wrapper: em/strong (`*`/`_`) or del/mark (`~~`/`==`).
        // `node.tag` is a valid element name, so createElement builds the right
        // box for all four. Past the nesting cap, render the whole span
        // (node.span covers openDelim..closeDelim) as inert literal source
        // instead of recursing — bounds this walker's recursion depth.
        if (depth >= MAX_INLINE_NESTING_DEPTH) {
          renderInertSource(node.span);
          break;
        }
        renderWrapped(document.createElement(node.tag), node.children, node.span, inLink);
        break;
      }
      default:
        assertNever(node);
    }
  }
  flushPending();
  return out;
}

// One-shot latches for the two diagnostics below. Module-scoped because
// `renderCellInto` runs per CELL on every content edit (table-widget.ts's
// `patchRow` re-renders every cell of the table), and both conditions are
// deterministic functions of the cell's bytes — so an unguarded log fires once
// per cell per keystroke for as long as the offending bytes stay in the table,
// and every repeat is byte-identical (the messages deliberately carry no cell
// identity). Same latch, same reason, as table-field.ts's
// `warnedMissingSkeletonField`.
let loggedUntiledMap = false;
let loggedRenderThrow = false;

/** Test-only: re-arm both latches. They are module-scoped BY DESIGN, which
 *  makes each diagnostic observable exactly once per module instance — a test
 *  that asserts one has to re-arm it first, or it pins nothing after whichever
 *  test happened to run first. (Re-importing the module through
 *  `vi.resetModules()` would re-arm them too, but it forks cell-source-map.ts's
 *  registry as well, so the fresh renderer would register maps that the test's
 *  own `getCellSourceMap` cannot see.) */
// Exported for tests.
export function resetCellRenderLogLatchesForTest(): void {
  loggedUntiledMap = false;
  loggedRenderThrow = false;
}

/** Render a cell's raw Markdown to DOM nodes AND the map describing them.
 *
 *  `renderedText` is read back off the emitted nodes rather than accumulated by
 *  the walker: it is the string cell-point.ts compares against the cell's live
 *  `textContent`, so deriving it from the same source as that comparison is
 *  what makes the check meaningful (a walker-side tally could agree with the
 *  runs while disagreeing with the DOM). */
function renderCellWithMap(
  raw: string,
  resourceBase: string,
  signal: AbortSignal
): { nodes: Node[]; map: CellSourceMap } {
  const ctx = newRenderContext();
  const nodes = renderReadonly(parseCellInline(raw), raw, resourceBase, 0, ctx, signal);
  const renderedText = nodes.map((n) => n.textContent ?? "").join("");
  // The runs MUST tile `renderedText` exactly: `sourceOffsetAt`'s interior
  // arithmetic (`run.from + (within - rendered)`, where `rendered` is the
  // running sum of the preceding runs' lengths) assumes it, so a gap —
  // rendered text emitted by a future walker arm without an `emitRun` — shifts
  // every later run and answers a wrong-but-exact-LOOKING offset that neither
  // half of cell-point.ts's staleness check can catch (`renderedText` is read
  // off the DOM, so it agrees with the DOM). Publish NO runs rather than a map
  // that lies: every boundary then answers null and the drag degrades to the
  // whole-cell snap.
  const tiled = ctx.cursor === renderedText.length;
  if (!tiled && !loggedUntiledMap) {
    loggedUntiledMap = true;
    // Lengths only — every field here is a number this file computed, so no
    // document byte is in the payload (edit-sync.ts precedent).
    console.error("[quoll] table cell source map does not tile its render; dropping runs", {
      cursor: ctx.cursor,
      renderedLength: renderedText.length,
      sourceLength: raw.length,
    });
  }
  return {
    nodes,
    map: {
      runs: tiled ? ctx.runs : [],
      sourceLength: asCellSourceOffset(raw.length),
      renderedText,
    },
  };
}

/** Defense in depth: the parser is bounded (iterative build + capped walker),
 *  but ANY unforeseen throw must not blank the table widget on seed — fall back
 *  to a single inert source-text node, matching the fail-closed pattern. The
 *  fallback carries the IDENTITY map that node deserves rather than no map at
 *  all: the source renders verbatim, so its offsets really are 1:1, and
 *  producing a map here is what stops a reused `patchRow` cell from keeping the
 *  stale map of whatever it rendered before. */
function renderCellSafely(
  raw: string,
  resourceBase: string,
  signal: AbortSignal
): { nodes: Node[]; map: CellSourceMap } {
  try {
    return renderCellWithMap(raw, resourceBase, signal);
  } catch (err) {
    // The payload carries the failure's SHAPE and nothing from the cell: a
    // name and a length, per the edit-sync.ts precedent. `err.message` is
    // deliberately NOT logged — `err` is not ours, and `assertNever`
    // (inline-ir.ts) interpolates the leaf it rejected, so a broken IR type
    // would put a document-derived destination into that string. A name plus a
    // length still says which failure fired and how big the cell was; recovering
    // the message costs a breakpoint, which is the right trade for a path that
    // only fires on a bug (Codex review, Conf 98).
    // FLATTENED to primitives rather than logged as an object because
    // `message`/`stack` are non-enumerable: any structured copy of this payload
    // (a test's `JSON.stringify`, a log shipper) sees `{}` for an Error and
    // cannot check what it carries — flattening is what makes the leak check in
    // cm-table-cell-map-failclosed.test.ts able to fail at all. Worth logging at
    // all now that a throw also changes drag mapping, not just the render: the
    // cell silently loses its inline constructs AND its exact offsets.
    if (!loggedRenderThrow) {
      loggedRenderThrow = true;
      console.error("[quoll] table cell render threw; falling back to inert source text", {
        // NO property of `err` is read — not `message`, not `name`. Both are
        // the thrower's to define: `assertNever` interpolates the leaf it
        // rejected into its message, a subclass can carry a source-derived
        // name, and either accessor can be a getter that throws INSIDE the
        // handler whose whole job is to keep this path from throwing. A fixed
        // category plus a length is what this module can honestly vouch for;
        // anything finer costs a breakpoint, which is the right trade for a
        // path that only fires on a bug (Codex review, Conf 98 then 88).
        // Residual, accepted: `instanceof` is not passive either — a thrown
        // Proxy whose `getPrototypeOf` trap throws would escape this handler
        // (Codex, Conf 93). Everything that throws on this path is OURS (the
        // tokenizer, the walker, a DOM call), none of which mints a Proxy, and
        // anything that could already runs code in this webview. Dropping to a
        // bare `typeof` would answer "object" for every Error — erasing the one
        // distinction this line exists to draw — so the classification stays.
        errKind: err instanceof Error ? "Error" : typeof err,
        length: raw.length,
      });
    }
    const start = asCellSourceOffset(0);
    const end = asCellSourceOffset(raw.length);
    return {
      nodes: [document.createTextNode(raw)],
      map: {
        // Empty source renders nothing, and a zero-length run is the one shape
        // `emitRun` refuses (two runs at the same rendered index make the
        // boundary lookup ambiguous). No runs is the identity map for "".
        runs: raw.length === 0 ? [] : [{ from: start, to: end, outerFrom: start, outerTo: end }],
        sourceLength: end,
        renderedText: raw,
      },
    };
  }
}

/** Nodes only — the general renderer API, for callers with no cell element and
 *  no drag to map (the raw-HTML inertness probes, the render tests). No widget
 *  root owns these nodes' lifetime, so there is no lifecycle-scoped
 *  `AbortSignal` to thread in from a caller — this mints its own, matching the
 *  pre-containment behaviour (no scoping at all) for this signature. */
// Exported for tests.
export function renderCellInline(raw: string, resourceBase = ""): Node[] {
  return renderCellSafely(raw, resourceBase, new AbortController().signal).nodes;
}

// The listener scope of a cell's CURRENT fill. `renderCellInto` is the only way
// to fill a cell, and it cuts the new scope and clears the cell in ONE
// synchronous operation — the old anchors are briefly still in the tree but
// nothing can dispatch to them before `cell.textContent = ""` detaches them.
// That synchrony — NOT statement order — is what makes aborting the previous
// fill's scope safe here and nowhere else: `cellFillSignal(...)` runs as an
// ARGUMENT to `renderCellSafely`, i.e. BEFORE the clear, so anything that puts
// an await / microtask between the two leaves live `<a>`s whose click and
// auxclick guards are already aborted — reopening the middle-click bypass of
// the host's `open-external` re-validation (widget-base.ts's "NOT re-cut per
// patch" paragraph is the other half of this pair).
const cellFillScope = new WeakMap<HTMLElement, AbortController>();

/** A signal for ONE fill of `cell`, chained to the widget's `outer` scope.
 *
 *  Why not just hand `outer` down: `outer` lives as long as the widget's ELEMENT,
 *  while `attachLinkClickGuard` binds two listeners per `<a>` on EVERY fill, and
 *  `patchRow` re-fills every cell of the table on every keystroke that changes
 *  the table's bytes. A `{ signal }` registration is kept alive by the signal's
 *  abort-algorithm list, so without a per-fill scope a table with N links retains
 *  2N more registrations — each holding a detached anchor — per keystroke, for
 *  the life of the element. (⚠️ MECHANISM verified against the code and the DOM
 *  abort-steps contract; the heap growth itself is NOT measured — happy-dom is
 *  not a faithful oracle for listener retention, so this was not reproduced in a
 *  real browser.)
 *
 *  Why the scope is cut HERE and not per patch in widget-base.ts: a patch is not
 *  required to rebuild what it bound to, so aborting an element-wide scope per
 *  patch could disarm the click/auxclick guard on links that are still live.
 *  Only the code that clears the nodes knows their listeners are dead. */
function cellFillSignal(cell: HTMLElement, outer: AbortSignal): AbortSignal {
  cellFillScope.get(cell)?.abort();
  const controller = new AbortController();
  cellFillScope.set(cell, controller);
  // ⚠️ There is deliberately NO `outer.aborted` branch, and its absence is the
  // FAIL-CLOSED direction rather than an oversight. `abort` is one-shot, so if
  // `outer` has already fired, this forwarder simply never runs: the child
  // controller stays live and the fill's click/auxclick guards bind ARMED. The
  // alternative — aborting the child up front so the fill "starts disarmed" —
  // binds no guard while `renderCellSafely` still assigns `a.href` and appends
  // the anchor, i.e. a LIVE link with the middle-click choke point documented on
  // `attachLinkClickGuard` removed. Blocked navigation is the safe failure; an
  // unguarded `<a>` is not. Leaving the condition out means no future edit has an
  // invariant to get wrong here.
  //
  // The guards always cancel click and auxclick, including modifier clicks.
  // They still block native click navigation when the root listener is gone.
  //
  // Scoped to the CHILD so the next fill's `abort()` above also deregisters this
  // forwarder: `outer` ends up holding one entry per cell, not one per fill,
  // which is the retention this whole helper exists to bound.
  outer.addEventListener("abort", () => controller.abort(), {
    signal: controller.signal,
    once: true,
  });
  return controller.signal;
}

/** Fill a rendered table cell: clear it, append the nodes, register the map —
 *  ONE operation, so a call site cannot append content without registering the
 *  map that describes it (which cell-point.ts would then read as "no mapping",
 *  or worse, satisfy with the previous render's map on a reused cell).
 *
 *  `signal` is REQUIRED (no default): this is the production widget's entry
 *  point (table-widget.ts's `buildRow` / `patchRow`, both inside a QuollWidget
 *  hook), and every link `<a>` it creates binds two listeners
 *  (`attachLinkClickGuard`) that must die with the cell's element — a caller
 *  that forgets to thread its hook's signal here is a type error, not an
 *  unscoped listener.
 *
 *  ⚠️ `resourceBase` carries NO default either, though it reads like an optional
 *  trailing option. It cannot: a parameter with an initializer that is followed
 *  by a required one is still required (`Expected 4 arguments, but got 3`), so
 *  the `= ""` that used to sit here advertised an optionality the type system
 *  never honoured. Every call site passes it positionally, so making the
 *  declaration honest changes no behaviour. */
export function renderCellInto(
  cell: HTMLElement,
  raw: string,
  resourceBase: string,
  signal: AbortSignal
): void {
  const { nodes, map } = renderCellSafely(raw, resourceBase, cellFillSignal(cell, signal));
  cell.textContent = "";
  for (const node of nodes) {
    cell.appendChild(node);
  }
  setCellSourceMap(cell, map);
}
