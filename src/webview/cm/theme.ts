// CodeMirror base theme + markdown highlight, built on VS Code CSS
// variables (the same --vscode-* contract styles.css already consumes,
// so themes update with zero JS bridge). No reveal/widget styling yet
// — C1 is plain live-styled Markdown.
//
// CSP note (review fix #34): these are CodeMirror StyleModules — when an
// EditorView mounts them, CM injects <style> elements into document.head.
// The webview CSP forbids unsourced inline styles, so the EditorView is
// constructed with EditorView.cspNonce.of(nonce) (Task 4) and the host CSP
// admits 'nonce-${nonce}' on style-src (webview-html.ts). The nonce is
// per-resolve / runtime-only, so it is supplied at the EditorView, NOT
// baked into these module-level constants.
import { HighlightStyle, syntaxHighlighting, type TagStyle } from "@codemirror/language";
import { EditorView } from "@codemirror/view";
import { tags as t } from "@lezer/highlight";
import { highlightTag } from "../../markdown/highlight-mark.js";

export const quollTheme = EditorView.theme({
  "&": {
    color: "var(--vscode-editor-foreground)",
    backgroundColor: "var(--vscode-editor-background)",
    // Editor-preset font-size (outline settings popover). This "&" (.cm-editor)
    // declaration is the one that WINS for the editor text — an element's own
    // declaration beats inheritance, so setting it on .quoll-editor never
    // reached the content. Default preset = var removed → var(--vscode-font-size).
    fontSize: "var(--quoll-editor-font-size, var(--vscode-font-size))",
    height: "100%",
  },
  // .cm-content is the SINGLE owner of the reading column (review fix #40):
  // max-width + padding live HERE, not on the host .quoll-editor (whose
  // PM-era max-width:44em + padding:3.5rem 2.5rem 6rem were REMOVED in C1
  // — keeping both would double the measure and the insets).
  // Padding on .cm-content (CM-idiomatic) also lets the deep bottom inset
  // scroll WITH the text. Values carry the styles.css reading-column
  // intent (60em measure, deep bottom padding). Readonly dimming stays on
  // .quoll-editor.read-only (styles.css, @layer base) — do NOT dim
  // .cm-content too.
  ".cm-content": {
    // Editor-preset font-family (outline settings popover). Default = var
    // removed → var(--vscode-font-family), today's exact rendering.
    fontFamily: "var(--quoll-editor-font-family, var(--vscode-font-family))",
    caretColor: "var(--vscode-editorCursor-foreground)",
    // Group-centre the [foldGutter][content] pair so the fold chevron (cm/fold)
    // sits beside the reading column, not the viewport edge. Deterministic
    // flex-basis (not flex-grow free-space) so centring does not depend on
    // Chromium's leftover-space distribution: a 60em column that shrinks on
    // narrow panes, centred by `.cm-scroller { justify-content }` below.
    flexGrow: "0",
    flexShrink: "1",
    // Editor-preset content width (outline settings popover). Default = var
    // removed → 60em, today's exact reading column.
    //
    // `!important` is load-bearing, not cosmetic: CodeMirror's DocView keeps a
    // "widest line seen" minWidth latch and writes it as an INLINE
    // `flex-basis: <px>` on this same `.cm-content` element on every DOM update
    // (@codemirror/view 6.43.0, DocView update just before tile.sync()). Under a
    // transient collapsed measure — the pinned-outline flex row reflowing as the
    // webview goes hidden→visible on a ⌘⌥K handoff — that latch captures a tiny
    // stale width (e.g. 65px). In stock CodeMirror `.cm-content` is
    // `flex-grow: 2`, so that basis is only a FLOOR that grow refills; our
    // `flex-grow: 0` above (for the centred reading column) turns the same basis
    // into an EXACT width, so the stale 65px pins the reading column to a sliver
    // and every line wraps at ~1 char. The latch only clears on a doc edit
    // touching its range, so a same-content reseed never releases it → the
    // collapse sticks. Quoll always runs `EditorView.lineWrapping` (editor.ts) +
    // `max-width: 100%` below, so contentDOM can never legitimately exceed
    // scrollDOM — the latch's `isWider` guard can only fire on degenerate
    // mid-reflow geometry, i.e. the write has no valid trigger here and only ever
    // carries garbage. `!important` makes THIS deterministic basis win over the
    // inline write, restoring the contract with no downside. (Caveat: a LAYERED
    // `!important` on this property in styles.css would outrank this unlayered
    // theme one — none exists today.) On a @codemirror/view bump, re-run the
    // regression in test/webview-browser/outline-sidebar-layout.browser.test.ts.
    flexBasis: "var(--quoll-editor-content-width, 60em) !important",
    maxWidth: "100%",
    padding: "3.5rem 2.5rem 6rem",
    // Body rhythm, tokenised. The value lives on :root as
    // --quoll-line-height (styles.css, base layer); the inline fallback
    // (1.7) keeps the declaration valid if the token is ever absent
    // (stylesheet load order / test env / a future sheet split) instead of
    // collapsing to an inherited value. A single token — or a
    // :root[data-quoll-theme="…"] override — retunes prose AND the block
    // widgets that inherit it. Without an explicit line-height the block
    // widgets compute their own, and the mismatch accumulates a click→caret
    // offset for every line below a widget.
    // Editor-preset line height (outline settings popover) layered ABOVE the
    // base --quoll-line-height token: default preset (Cozy) removes the var →
    // var(--quoll-line-height, 1.7), today's exact rhythm.
    lineHeight: "var(--quoll-editor-line-height, var(--quoll-line-height, 1.7))",
  },
  // The fold gutter (cm/fold) is ALWAYS mounted, so CM's view baseTheme paints
  // `.cm-gutters` with a grey background (#f5f5f5 light / #333338 dark) + a 1px
  // right border on EVERY line — an unwanted vertical band to the left of the
  // centred reading column. Neutralise the paint so an empty gutter column is
  // invisible whitespace (a chevron still shows beside foldable lines). The
  // border is zeroed on the SAME double-class selectors CM uses
  // (`.cm-gutters-before` / `.cm-gutters-after`) so this wins on specificity, not
  // just on EditorView.theme's cascade priority over baseTheme. Shared by the
  // opt-in lint gutter (same `.cm-gutters` wrapper) — also an improvement there.
  ".cm-gutters": {
    backgroundColor: "transparent",
  },
  ".cm-gutters.cm-gutters-before": {
    borderRightWidth: "0",
  },
  ".cm-gutters.cm-gutters-after": {
    borderLeftWidth: "0",
  },
  // Inter-list-item vertical breathing room. list-hang-indent.ts marks every
  // list-item MARKER line (the item's first line) with `.quoll-list-hang`, so a
  // top inset here separates consecutive bullet / ordered / task items without
  // touching intra-item continuation lines. Lives in this EditorView.theme (not
  // styles.css) for the same reason as blockStyleThemeSpec: only an unlayered,
  // editor-scoped CM theme beats CM's baseTheme `.cm-line { padding: 0 2px 0 6px }`
  // — and the two-class `.cm-line.quoll-list-hang` selector outranks that base
  // `.cm-line` on specificity. `padding-top` (not margin) keeps the gap INSIDE
  // the line box CodeMirror measures, so click→caret geometry stays accurate.
  // It is orthogonal to the decoration's INLINE `text-indent` / `padding-inline-start`
  // (horizontal hang), so nested-list alignment is untouched. Token retunes it
  // from :root (styles.css); display-only — the Markdown bytes never change.
  ".cm-line.quoll-list-hang": {
    paddingTop: "var(--quoll-list-item-gap, 0.5em)",
  },
  ".cm-cursor, .cm-dropCursor": {
    borderLeftColor: "var(--vscode-editorCursor-foreground)",
  },
  // Selection highlight: per-theme --quoll-selection-fill (styles.css) darkens
  // the DARK selection ~18% via color-mix while LIGHT/HC keep the plain host
  // colour; the --vscode-* fallback makes a pre-class frame degrade to the host
  // selection unchanged.
  "&.cm-focused .cm-selectionBackground, .cm-selectionBackground": {
    backgroundColor: "var(--quoll-selection-fill, var(--vscode-editor-selectionBackground))",
  },
  ".cm-scroller": { overflow: "auto", justifyContent: "safe center" },
});

// The single JS reference to the `.cm-line` start-padding token. Points at the
// EXISTING `--quoll-column-inset-left` (styles.css :root — see its comment there:
// the tokenised single-source mirror of CM's base `.cm-line` 6px left inset,
// already reserved by the fenced-code / blockquote / collapse-bar panels). The
// `.cm-line` padding rule below AND the list-hang decoration base (list-hang-indent.ts)
// both use THIS constant, so the line padding, the panels, and the hang base all
// derive from ONE source and can never silently drift. 6px fallback keeps
// token-less environments (unit tests) byte-compatible.
export const CM_LINE_START_PADDING = "var(--quoll-column-inset-left, 6px)";

// Quoll applies the shared column-inset token to the ACTUAL `.cm-line` left
// padding. CodeMirror's baseTheme sets `.cm-line { padding: 0 2px 0 6px }` (a
// private dist value); this closes the loop that styles.css's --quoll-column-inset-left
// comment describes — the panels already MIRROR that token, and now the line
// itself uses it too, so retuning the one :root token moves every inset together.
// An EditorView.theme (not styles.css) so the single-class `.cm-line` rule beats
// CM's unlayered baseTheme by cascade order (baseTheme is Prec.lowest-wrapped).
// Exported for tests.
export const cmLinePaddingThemeSpec = {
  ".cm-line": {
    paddingLeft: CM_LINE_START_PADDING,
  },
};

export const quollCmLinePaddingTheme = EditorView.theme(cmLinePaddingThemeSpec);

// Muted ink for quoted prose — plain blockquotes AND callouts. A callout inherits
// the blockquote panel's fill, column alignment and TEXT colour wholesale; the only
// thing unique to a callout is its per-type left accent bar, painted separately
// below via --quoll-callout-accent.
//
// WHY THE MIX (A11Y-10, AA contrast floor): the BARE host descriptionForeground is
// #717171 in Default Light+, which lands at 4.44:1 on the --quoll-surface-fill quote
// panel (#f1f4fc) — under the 4.5:1 AA normal-text threshold. This has always been
// the value; it is a long-standing shortfall, not a regression (evidence: the A11Y-10
// entry in docs/a11y-audit/2026-07-24-widget-surface.md). Nudge it 10% toward the
// editor FOREGROUND, exactly as A11Y-08 did for the frontmatter card (styles.css
// .quoll-frontmatter-block): the mix is monotonic — it darkens on light and lightens
// on dark, so contrast only ever rises — while the ink stays host-theme-adaptive and
// visibly quieter than body prose. Measured via `pnpm a11y:probe`: 4.44 → 5.24
// (light), 5.70 → 6.16 (dark), 5.47 → 6.06 (hc-light), 9.96 → 10.89 (hc-dark).
//
// SCOPE of those ratios: they are the depth-1 BASE panel, which is what the `90%`
// FALLBACK below encodes. A nested `> >` / `> > >` line mixes the fill a further
// 7% / 14% toward the editor foreground (the -depth-2/-3 rules below), and against
// those darker fills the shared depth-1 ink measured 4.49 (depth-2) and 3.81
// (depth-3) in light — both under AA.
//
// A11Y-13 closes that by making the mix PERCENTAGE an inherited custom property:
// each depth rule steps `--quoll-quote-ink-mix` down 14 points (90 → 76 → 62),
// TWICE its own fill's 7-point step, so the ink tracks the fill level for level.
// (A11Y-17: the original 7-point ink step — 90 → 83 → 76 — cleared the four
// palettes below but left VS Code's bundled 2026 Dark at 4.24:1 on depth-3; at
// 14 points it resolves 5.22 / 4.97 / 4.62 there.) Custom
// properties inherit, so the `t.quote` span INSIDE a nested line re-resolves this
// one formula at its own depth — no per-depth colour constant, and no specificity
// fight with the generated highlight class. (Carrying a custom property on a
// `.cm-line` rule is the established shape here: the callout type rules already
// set `--quoll-callout-accent`.) Depth 4+ needs no rule of its own —
// blockquoteDepthClass clamps at BLOCKQUOTE_MAX_DEPTH, so deeper lines reuse the
// depth-3 class and its fill and ink plateau TOGETHER. A future depth-4 fill MUST
// bring its own ink step (pinned by cm-decoration-block-style.test.ts).
//
// MEASURED, not derived — `pnpm a11y:probe` over the four shipped palettes, on the
// SPAN the reader actually sees. depth-2 / depth-3, shared depth-1 ink → 7-point
// step (A11Y-13) → 14-point step (A11Y-17):
//   light    4.49 → 5.06 → 5.72    3.81 → 4.85 → 6.22   (the AA failure A11Y-13 closed)
//   dark     5.48 → 5.74 → 6.01    4.75 → 5.18 → 5.62
//   hc-light 5.66 → 6.03 → 6.43    5.25 → 5.91 → 6.67
//   hc-dark 10.24 → 10.79 → 11.36  8.95 → 9.83 → 10.77
// (2026 Dark has no harness palette, so its numbers above are the CI model's, not
// the probe's.)
// The depth-1 base is untouched by construction and measured unchanged (5.24 /
// 6.16 / 6.06 / 10.89). A nested line INSIDE a callout measures identical to a
// plain one at the same depth, which is the callout rules adding no fill and no
// colour of their own (pinned by cm-decoration-block-style.test.ts).
//
// The direction of travel is toward `editor-foreground`, which is LIGHT in
// dark/hc-dark and DARK in hc-light, so each step is EXPECTED to help in every
// kind — but `color-mix()` is not linear in contrast ratio and each palette sits
// differently against its own surface, so treat the table as the numbers that were
// measured, NOT as a proof that a future palette rises. Re-run the probe when a
// palette changes — CI does NOT make that instruction obsolete. What CI gained in
// A11Y-14 is narrower than it sounds: test/webview/cm-quote-ink-contrast.test.ts
// resolves this formula over the four palettes transcribed in
// scripts/preview/vscode-theme-palettes.mjs (plus its EXTRA_THEMES — 2026 Dark /
// 2026 Light, since A11Y-17) and asserts each result clears the 4.5
// AA floor. It does not re-verify the table above — a retune that moves every
// ratio while staying over 4.5 leaves these numbers stale and CI green — and it
// cannot see a host at all, so a VS Code release or a third-party theme that
// changes descriptionForeground is still visible only to the probe.
//
// STILL do NOT close a nested-contrast gap by retuning the depth FILL mixes:
// `.cm-line.quoll-blockquote-depth-2/-3` apply only on NESTED lines
// (blockquoteDepthClass returns null below depth 2, block-style.ts), so a depth-1
// line never carries either class and the base panel is untouched by that lever —
// the cost of retuning the mixes is a weaker nesting cue (the deeper bands would
// read closer to the base panel), not a moved base panel. What DOES move the base
// panel is retuning the `90%` fallback itself, since depth-1 falls back to it.
//
// CONCRETE FALLBACKS (not a nested `var()` chain) because color-mix cannot take
// `inherit`, and a nested fallback is invisible to happy-dom's CSSOM. They keep the
// mix well-formed when ONE token is missing; they assume host var injection already
// succeeded and are NOT a defence against VS Code injecting no --vscode-* at all
// (both absent ⇒ a fixed, non-adaptive grey — the same trade-off already accepted
// for A11Y-08's frontmatter card, styles.css .quoll-frontmatter-block).
//
// ONE const, TWO use sites, kept in sync — NOT because they paint disjoint content.
// `@lezer/markdown` maps `"Blockquote/...": tags.quote`, and Lezer's `/...` is
// Mode.Inherit, so the `quote` tag reaches EVERY descendant inside a quote — the
// `>` marker, plain prose, emphasis, links, all of it. There is no ancestor cascade
// involved: @lezer/highlight CONCATENATES the inherited tag class onto the node's
// own class and emits ONE span, so a link inside a quote is a single element
// carrying both classes, and which colour lands is decided by RULE ORDER —
// HighlightStyle.define emits its rules in spec order and documents that later
// entries take CSS precedence. `{ tag: t.quote, … }` is therefore kept LAST in
// quollHighlightSpec deliberately: that position is load-bearing, not incidental.
// Move it and the accent tokens repaint quoted links and headings (light depth-3
// green measures 3.99:1, sub-AA), so the order is pinned by
// test/webview/cm-quote-ink-contrast.test.ts. Being last is what makes the
// `t.quote` entry below paint essentially all visible quoted text, leaving
// `.cm-line.quoll-blockquote`'s copy painting almost nothing the reader sees. That
// copy still has to track QUOTE_INK exactly,
// because `pnpm a11y:probe`'s `calloutFirstLine` sample reads `.cm-line.quoll-callout`'s
// OWN computed colour, not the span inside it: a drift here would silently stop the
// probe reflecting the colour the reader actually sees, while nothing on screen
// changed.
const QUOTE_INK =
  "color-mix(in srgb, var(--vscode-descriptionForeground, #616161) var(--quoll-quote-ink-mix, 90%), var(--vscode-editor-foreground, #000))";

// Markdown token styling. Lezer tags → CSS. Heading sizes give the
// Notion-ish hierarchy without rich nodes; the syntax marks stay
// visible (no reveal in C1).
// Exported so cm-decoration-block-style.test.ts can pin the navy+green token
// references on the spec OBJECT (same pattern as blockStyleThemeSpec) rather
// than a brittle source-text regex.
// Exported for tests.
export const quollHighlightSpec: TagStyle[] = [
  // Headings: navy-blue structural accent (size/weight already differentiate level).
  {
    tag: t.heading1,
    fontSize: "1.8em",
    fontWeight: "700",
    color: "var(--quoll-accent-blue, var(--vscode-editor-foreground))",
  },
  {
    tag: t.heading2,
    fontSize: "1.5em",
    fontWeight: "700",
    color: "var(--quoll-accent-blue, var(--vscode-editor-foreground))",
  },
  {
    tag: t.heading3,
    fontSize: "1.2em",
    fontWeight: "600",
    color: "var(--quoll-accent-blue, var(--vscode-editor-foreground))",
  },
  {
    tag: [t.heading4, t.heading5, t.heading6],
    fontWeight: "600",
    color: "var(--quoll-accent-blue, var(--vscode-editor-foreground))",
  },
  { tag: t.strong, fontWeight: "700" },
  { tag: t.emphasis, fontStyle: "italic" },
  { tag: t.strikethrough, textDecoration: "line-through" },
  // Obsidian-style ==highlight== mark. A warm highlighter tint keyed on the
  // custom highlightTag (src/markdown/highlight-mark.ts). Geometry-safe like the
  // inline-code pill below: bg + border-radius + a spread-only box-shadow extend
  // the tint ~2px around the glyphs WITHOUT layout impact, so coordsAtPos /
  // click→caret stay accurate (padding would shift them). Text stays the line
  // foreground for legibility; the tint is theme-tuned via --quoll-highlight-bg
  // (styles.css), with a host find-match fallback for the pre-theme-class frame.
  {
    tag: highlightTag,
    backgroundColor:
      "var(--quoll-highlight-bg, var(--vscode-editor-findMatchHighlightBackground, rgba(255, 214, 92, 0.4)))",
    borderRadius: "3px",
    boxShadow:
      "0 0 0 2px var(--quoll-highlight-bg, var(--vscode-editor-findMatchHighlightBackground, rgba(255, 214, 92, 0.4)))",
  },
  // Inline code: a subtle navy pill. The monospace tag covers BOTH inline code
  // (InlineCode) AND fenced code text (CodeText) — see @lezer/markdown
  // "InlineCode CodeText": tags.monospace. So this background applies to inline
  // code in prose AND inside fenced blocks; inside a fenced block the same navy
  // is already painted by the .cm-line.quoll-fenced-code line background, so it
  // is seamless (identical colour). DELIBERATELY no padding: padding on an
  // inline token shifts CM's coordsAtPos and would skew click→caret; bg +
  // border-radius are paint-only and geometry-safe. Text colour is left as the
  // line foreground so multi-line fenced code stays fully legible.
  //
  // The box-shadow gives the pill ~2px of visual inset around the glyphs
  // WITHOUT layout impact: a spread-only shadow (0 offset, 0 blur, 2px spread)
  // in the same surface-fill paints a ring that extends the fill outward, so
  // glyphs no longer sit flush against the fill edge. It paints outside layout
  // (unlike padding) so coordsAtPos / click→caret metrics stay untouched.
  // Inside a fenced block the ring colour matches the line background, so it
  // stays seamless there too.
  //
  // Accepted trade-off: painting the fill OUTSIDE layout is the whole point
  // (padding would shift coordsAtPos), so the opaque ring necessarily bleeds
  // ~2px over anything directly abutting the token — the trailing glyph of a
  // no-space neighbour (`word`code`word`) or a selection highlight under the
  // pill. In practice the 2px lands mostly in inter-glyph whitespace so text
  // stays legible, and inline code is near-always space-delimited; any
  // horizontal-inset approach that avoids this would have to move layout,
  // which is exactly the geometry desync we are avoiding.
  {
    tag: [t.monospace],
    fontFamily: "var(--vscode-editor-font-family, monospace)",
    backgroundColor: "var(--quoll-surface-fill, transparent)",
    borderRadius: "3px",
    boxShadow: "0 0 0 2px var(--quoll-surface-fill, transparent)",
  },
  // Links: green content/action accent (clickability affordance is the cursor +
  // underline supplied elsewhere; colour is the accent).
  { tag: t.link, color: "var(--quoll-accent-green, var(--vscode-textLink-foreground))" },
  { tag: t.url, color: "var(--quoll-accent-green, var(--vscode-textLink-foreground))" },
  { tag: t.quote, color: QUOTE_INK },
];

const quollHighlight = HighlightStyle.define(quollHighlightSpec);

export const quollHighlighting = syntaxHighlighting(quollHighlight);

// Code-block token styling — the VISUAL spec only. The scoping/composition lives in
// fenced-code/fenced-code-highlight-languages.ts (which imports this spec and builds one
// language-SCOPED HighlightStyle per nested code language). Because that highlighter is
// scoped, this palette applies ONLY inside nested code trees — never to outer-Markdown
// nodes that share a tag or a tag ancestor (TaskMarker→atom→keyword, LinkTitle→string,
// HTML Comment→comment, entities/Emoji→character→string). So this spec is free to style
// the full useful code tag set, including t.atom, without leaking into prose. Colours
// ride the per-theme accent CSS vars (styles.css) for legibility on the navy
// --quoll-surface-fill fenced background in both themes. Display-only mark pass, zero
// serialization effect. Pinned by cm-code-block-highlight.test.ts.
export const quollCodeHighlightSpec: TagStyle[] = [
  {
    tag: [t.keyword, t.controlKeyword, t.operatorKeyword, t.moduleKeyword, t.definitionKeyword],
    color: "var(--quoll-accent-blue, var(--vscode-editor-foreground))",
    fontWeight: "600",
  },
  {
    tag: [t.typeName, t.className, t.namespace, t.tagName],
    color: "var(--quoll-accent-blue, var(--vscode-editor-foreground))",
  },
  {
    tag: [t.string, t.special(t.string), t.regexp],
    color: "var(--quoll-accent-green, var(--vscode-textLink-foreground))",
  },
  {
    // t.atom covers JS true/false/null (the JS legacy mode emits `atom`, not bool/null);
    // safe to include because the highlighter is language-scoped (won't touch TaskMarker).
    tag: [t.number, t.atom, t.bool, t.null],
    color: "var(--quoll-code-literal, var(--quoll-accent-green, var(--vscode-editor-foreground)))",
  },
  {
    tag: [t.comment, t.lineComment, t.blockComment],
    color: "var(--vscode-descriptionForeground)",
    fontStyle: "italic",
  },
  { tag: t.invalid, color: "var(--vscode-errorForeground)" },
];

// Style-FREE marker highlighter: emits STABLE class names on the two inline
// tokens whose look would otherwise be flattened by the nascent-setext reset
// (setext-nascent-reveal.ts + styles.css). Setting `class` makes CM emit NO CSS
// of its own (it uses `style.class || def(...)` — the generated-CSS branch is
// skipped), so this layer never affects normal rendering: it only tags spans.
// It rides the SAME shared treeHighlighter as quollHighlighting, so the class it
// emits is UNION'd onto the same span (`ͼstrong quoll-tok-strong`) — the seam
// styles.css's `.quoll-setext-nascent-raw .quoll-tok-*` keep-rules re-assert
// bold/link-colour against the reset. The two tokens mirror quollHighlightSpec's
// only weight/colour tokens (t.strong → font-weight; t.link/t.url → colour); the
// reset leaves font-style/text-decoration/background untouched, so italic /
// strikethrough / inline-code need no marker. Keyed on the SAME tags the visual
// spec uses, so "only what is bold/green today is kept" stays structurally in
// sync (no node-name duplication to drift). Mounted alongside quollHighlighting
// in editor.ts; pinned by cm-decoration-setext-nascent-render.test.ts.
const TOK_STRONG_CLASS = "quoll-tok-strong";
const TOK_LINK_CLASS = "quoll-tok-link";
// For the find matches below, not the reset: the tokens quollHighlightSpec gives a
// background and a spread shadow, which a match has to clear.
const TOK_FILLED_CLASS = "quoll-tok-filled";

export const quollTokenMarkers = syntaxHighlighting(
  HighlightStyle.define([
    { tag: t.strong, class: TOK_STRONG_CLASS },
    { tag: [t.link, t.url], class: TOK_LINK_CLASS },
    { tag: [t.monospace, highlightTag], class: TOK_FILLED_CLASS },
  ])
);

// Shared elliptical corner radii + vertical breathing room for every rounded block
// EDGE — the fenced-code / blockquote OPEN (top) and CLOSE (bottom) fence lines, plus
// the collapse-bar footer (collapseBarFooterCorner below). Radii are ELLIPTICAL to
// compensate for `background-clip: padding-box` (see .quoll-fenced-code): the visible
// fill is the PADDING box, whose corner radius is the border-box radius MINUS the
// transparent alignment border. --quoll-block-radius is the wanted PAINTED round, so the
// border-box HORIZONTAL radius is bumped by that border width (`radius + 6px` left,
// `radius + 2px` right); the vertical borders are 0 here, so the vertical radius passes
// through as the token value. The vertical breathing room is --quoll-block-pad-y. All
// tokens are SHARED across the surfaces — retuning :root moves them together. Kept as a
// top/bottom factory (NOT a bottom-edge const reused directly) because the -open rules
// are the TOP-edge mirror. The 6px/2px inset literals live ONCE here; each edge variant
// is pinned by cm-decoration-block-style.test.ts / cm-fenced-code-collapse.test.ts.
//
// The EXTERNAL gap that separates a panel from the block directly above/below it is
// deliberately NOT here — it rides a SEPARATE rule (blockEdgeGapCorner below) applied only
// to the builder-emitted `.quoll-*-outer-open` / `-outer-close` classes. It cannot live on
// this factory because -open/-close are applied to EVERY block node's first/last line,
// including a NESTED quote's inner line (`> > inner` carries quoll-blockquote-open while
// inside the outer panel — see block-style.ts) — a gap there would punch a transparent
// strip through the middle of the parent panel. The block-style.ts builder decides the
// TRUE outer boundary from the document model and emits the `-outer-*` class only there.
const blockEdgeLeftRadius =
  "calc(var(--quoll-block-radius, 8px) + var(--quoll-column-inset-left, 6px)) var(--quoll-block-radius, 8px)";
const blockEdgeRightRadius =
  "calc(var(--quoll-block-radius, 8px) + var(--quoll-column-inset-right, 2px)) var(--quoll-block-radius, 8px)";
const blockEdgeCorner = (edge: "top" | "bottom"): Record<string, string> =>
  edge === "top"
    ? {
        borderTopLeftRadius: blockEdgeLeftRadius,
        borderTopRightRadius: blockEdgeRightRadius,
        paddingTop: "var(--quoll-block-pad-y, 12px)",
      }
    : {
        borderBottomLeftRadius: blockEdgeLeftRadius,
        borderBottomRightRadius: blockEdgeRightRadius,
        paddingBottom: "var(--quoll-block-pad-y, 12px)",
      };

// EXTERNAL vertical gap on a panel's TRUE outer boundary line — a TRANSPARENT vertical
// border sourced from --quoll-block-gap-y. The panel surfaces paint with
// `background-clip: padding-box`, so the transparent border renders the editor background
// through it (a real gap) WITHOUT a `.cm-line` margin (which would break CM's line
// geometry — a border, like padding, stays inside the box CM measures, so posAtCoords
// stays accurate; heading-rhythm padding precedent). Because the border is on the SAME
// axis the fill clips to, it ALSO eats the painted vertical corner radius the same way the
// horizontal alignment border eats the horizontal one — so the vertical radius term is
// bumped by --quoll-block-gap-y here (mirroring the `+ inset` horizontal compensation on
// blockEdge*Radius) to keep the painted corner a true --quoll-block-radius round. Applied
// ONLY via the builder-emitted `.quoll-*-outer-open` / `-outer-close` classes (the
// block-style.ts decoration builder marks the panel's TRUE outer boundary from the document
// model), so nested/continuation edges inside a panel are untouched. Pinned by
// cm-decoration-block-style.test.ts.
const blockEdgeGap = "var(--quoll-block-gap-y, 8px) solid transparent";
const blockEdgeGapLeftRadius =
  "calc(var(--quoll-block-radius, 8px) + var(--quoll-column-inset-left, 6px)) calc(var(--quoll-block-radius, 8px) + var(--quoll-block-gap-y, 8px))";
const blockEdgeGapRightRadius =
  "calc(var(--quoll-block-radius, 8px) + var(--quoll-column-inset-right, 2px)) calc(var(--quoll-block-radius, 8px) + var(--quoll-block-gap-y, 8px))";
const blockEdgeGapCorner = (edge: "top" | "bottom"): Record<string, string> =>
  edge === "top"
    ? {
        borderTop: blockEdgeGap,
        borderTopLeftRadius: blockEdgeGapLeftRadius,
        borderTopRightRadius: blockEdgeGapRightRadius,
      }
    : {
        borderBottom: blockEdgeGap,
        borderBottomLeftRadius: blockEdgeGapLeftRadius,
        borderBottomRightRadius: blockEdgeGapRightRadius,
      };

// Callout accent, shared by the callout ROWS (`.cm-line.quoll-callout-*`, in
// blockStyleThemeSpec) and the blockquote collapse BAR (`.quoll-blockquote-collapse-bar
// .quoll-callout-*`, in collapseToggleThemeSpec): one per-type table and one bar shadow,
// so the bar's accent can never drift from the rows'.
const calloutAccentBar = "inset 2px 0 0 0 var(--quoll-callout-accent)";
const calloutAccents = {
  note: "var(--vscode-editorInfo-foreground, var(--vscode-charts-blue, #3794ff))",
  tip: "var(--vscode-charts-green, var(--vscode-terminal-ansiGreen, #3fb950))",
  important: "var(--vscode-charts-purple, #a371f7)",
  warning: "var(--vscode-editorWarning-foreground, var(--vscode-charts-yellow, #d29922))",
  caution: "var(--vscode-editorError-foreground, var(--vscode-charts-red, #f85149))",
} as const;
/** `<base>.quoll-callout-<type>` → `{ --quoll-callout-accent }` for every callout type. */
function calloutRuleSet(base: string): Record<string, { "--quoll-callout-accent": string }> {
  return Object.fromEntries(
    Object.entries(calloutAccents).map(([type, accent]) => [
      `${base}.quoll-callout-${type}`,
      { "--quoll-callout-accent": accent },
    ])
  );
}

// Fenced-code panel + blockquote rule styling for the block-style.ts line
// decorations. Lives HERE (an EditorView.theme), NOT styles.css: CM's base
// theme sets `.cm-line { padding: 0 2px 0 6px }` UNLAYERED, which beats
// every layered styles.css rule (see styles.css header) — only another
// unlayered CM theme can override the line padding. Two wins stack: CM
// gives EditorView.theme rules higher precedence than baseTheme, AND the
// two-class `.cm-line.<class>` selectors outrank baseTheme's single-class
// `.cm-line` on specificity (both selectors gain the editor-scope prefix CM
// injects). Values mirror Markdown Studio's `pre` / `blockquote` treatment;
// token colours stay owned by quollHighlight above, so no syntax palette is
// duplicated here.
//
// Kept as a SEPARATE theme extension (not merged into quollTheme) so the
// spec stays exportable as a plain object — cm-decoration-block-style.test.ts
// pins the contract directly (EditorView.theme returns an opaque Extension).
// Merging into quollTheme (Codex Conf 91) would save one registration line
// but lose the testable export and mix block-decoration styling into the
// structural base theme; the single-responsibility split is preferred.
// Exported for tests.
export const blockStyleThemeSpec = {
  // Fenced-code panel: theme-aware subtle background, monospace, slightly
  // smaller. Horizontal padding overrides CM's 6px/2px line padding.
  ".cm-line.quoll-fenced-code": {
    // Navy surface tint; host + hard fallbacks retained for the pre-theme-class frame.
    backgroundColor:
      "var(--quoll-surface-fill, var(--vscode-textCodeBlock-background, rgba(255, 255, 255, 0.05)))",
    fontFamily: "var(--vscode-editor-font-family, monospace)",
    fontSize: "0.9em",
    boxSizing: "border-box",
    // Body-text-column alignment — see the shared rationale on .quoll-blockquote
    // below. Transparent 6px/2px borders reserve CM's base `.cm-line` text inset
    // and `background-clip: padding-box` paints the tint only inside them, so the
    // fill lands flush with paragraph text without moving the line's layout box.
    // The --quoll-block-pad-x interior padding then insets the code within the panel
    // (a SHARED token with the blockquote below so the two surfaces never drift). The
    // vertical inset is the separate --quoll-block-pad-y (tighter than the horizontal),
    // applied on the -open/-close edge lines only.
    borderLeft: "var(--quoll-column-inset-left, 6px) solid transparent",
    borderRight: "var(--quoll-column-inset-right, 2px) solid transparent",
    backgroundClip: "padding-box",
    paddingLeft: "var(--quoll-block-pad-x, 16px)",
    paddingRight: "var(--quoll-block-pad-x, 16px)",
  },
  // Round the top + add top breathing room only on the opening fence line — the shared
  // elliptical corner spec (blockEdgeCorner; its doc comment explains the padding-box
  // radius compensation and the SHARED --quoll-block-* tokens). The EXTERNAL gap rides a
  // SEPARATE adjacency-gated rule below (mirroring the blockquote split).
  ".cm-line.quoll-fenced-code-open": blockEdgeCorner("top"),
  // Round the bottom + bottom breathing room only on the closing fence line
  // (blockEdgeCorner's bottom mirror).
  ".cm-line.quoll-fenced-code-close": blockEdgeCorner("bottom"),
  // EXTERNAL gap at the fenced-code panel's TRUE top boundary. The boundary decision is
  // made in the block-style.ts DECORATION BUILDER (document-model, viewport-independent):
  // it emits `.quoll-fenced-code-outer-open` on the panel's real top edge line ONLY when
  // the block is a true outer boundary — not inside a quote, not directly below another
  // panel line, and not the second of two directly-adjacent fenced blocks. So this rule is
  // UNCONDITIONAL (no rendered-sibling `:not(...)` gate that CM virtualisation could
  // misfire at the render edge). blockEdgeGapCorner adds the transparent --quoll-block-gap-y
  // border + vertical-radius compensation; the outer class co-occurs with the base -open on
  // the same line, so the compensated radii layer on top. Pinned by
  // cm-decoration-block-style.test.ts.
  ".cm-line.quoll-fenced-code-outer-open": blockEdgeGapCorner("top"),
  // EXTERNAL gap at the panel's TRUE bottom boundary (builder-emitted
  // `.quoll-fenced-code-outer-close`; unconditional, same rationale as the top). The one
  // render-time interaction the builder CANNOT see is the "Show less" collapse bar (a block
  // widget): in the caret-out expanded state `-outer-close` migrates onto the last body line
  // sitting ABOVE the bar, so the bar footer (the real panel bottom) must own the gap. That
  // is handled by a narrow widget-adjacency override in collapseToggleThemeSpec below
  // (`:has(+ collapse-bar)` → borderBottom:0), NOT by gating this rule — a widget's
  // adjacency is reliable, unlike the virtualised line-panel-membership the old `:not(...)`
  // gates read.
  ".cm-line.quoll-fenced-code-outer-close": blockEdgeGapCorner("bottom"),
  // Blockquote: subtle navy fill + muted text. The fill lands on every quote
  // line so the panel is continuous; horizontal padding insets the text from
  // the fill's edges.
  ".cm-line.quoll-blockquote": {
    // The subtle navy fill alone affords "this is a quote"; text stays muted
    // (QUOTE_INK) since a quote is secondary. (The former green left rule was
    // removed 2026-07-01 — the fill carries the affordance.)
    backgroundColor: "var(--quoll-surface-fill, transparent)",
    // Body-text-column alignment (2026-07-01 overflow re-report; SHARED contract
    // for .quoll-fenced-code and .quoll-fenced-collapse-bar). The navy fill is a
    // .cm-line background. A .cm-line is width:auto inside the centred .cm-content
    // reading column, so its border-box exactly fills .cm-content's CONTENT box —
    // it never overflows the column container. BUT CodeMirror's base
    // `.cm-line { padding: 0 2px 0 6px }` insets BODY text by 6px left / 2px right,
    // and a border-box-clipped fill ignores that inset, so it would sit 6px/2px
    // OUTSIDE the body-text column and read as "wider than paragraphs". (#225's
    // added padding only moved the panel's INNER text; it never moved the fill
    // edges — box-sizing:border-box is a no-op while width is auto, so the bleed
    // survived.) FIX: reserve that base inset as a TRANSPARENT 6px/2px border and
    // paint the tint only inside it via `background-clip: padding-box`. The fill
    // then lands exactly on the body-text column — flush with paragraphs and list
    // items on BOTH edges — WITHOUT shrinking the line's layout box (the border-box
    // stays full width, so CM's line geometry and the block-widget `margin:0`
    // height invariant are both untouched; a horizontal margin was rejected for
    // that reason). Left/right borders add no vertical height, and hit-testing is
    // unchanged, so posAtCoords stays glyph-accurate. The --quoll-block-pad-x interior
    // padding (SHARED with the fenced-code panel above; the tighter vertical inset is
    // --quoll-block-pad-y on the -open/-close lines) then insets the quote text
    // within the panel; box-sizing:border-box keeps the border+padding inside a
    // future explicit width. See the -open/-close corners
    // for the elliptical-radius compensation the clip requires. Pinned by
    // cm-decoration-block-style.test.ts; real-pixel alignment + click→caret
    // accuracy are verified in the browser harness (happy-dom has no layout —
    // fenced-collapse precedent).
    boxSizing: "border-box",
    borderLeft: "var(--quoll-column-inset-left, 6px) solid transparent",
    borderRight: "var(--quoll-column-inset-right, 2px) solid transparent",
    backgroundClip: "padding-box",
    paddingLeft: "var(--quoll-block-pad-x, 16px)",
    paddingRight: "var(--quoll-block-pad-x, 16px)",
    color: QUOTE_INK,
  },
  // Round the top corners on the opening quote line, mirroring the fenced-code panel
  // — same shared elliptical corner spec (blockEdgeCorner). Real-pixel geometry is
  // checked in the browser harness (happy-dom has no layout — fenced-collapse precedent).
  ".cm-line.quoll-blockquote-open": blockEdgeCorner("top"),
  // Round the bottom corners on the closing quote line (blockEdgeCorner's bottom mirror).
  ".cm-line.quoll-blockquote-close": blockEdgeCorner("bottom"),
  // EXTERNAL gap at the quote/callout panel's TRUE top boundary (builder-emitted
  // `.quoll-blockquote-outer-open`; blockEdgeGapCorner adds the transparent border +
  // vertical-radius compensation). The block-style.ts builder emits this class ONLY on the
  // OUTERMOST quote's open edge (document-model `hasBlockquoteAncestor` gate), so a
  // nested/continuation `> > inner` open never carries it and no transparent strip splits
  // the parent panel — replacing the old rendered-sibling `:not(.quoll-blockquote + …)`
  // gate that CM virtualisation could misfire at the render edge. Callouts inherit this
  // (their lines carry -blockquote-open too), and a hidden untitled-marker callout migrates the
  // outer class onto the first visible body line exactly as -open migrates. The outer class
  // co-occurs with the base -open on the same line, so the compensated radii layer on top.
  ".cm-line.quoll-blockquote-outer-open": blockEdgeGapCorner("top"),
  // EXTERNAL gap at the TRUE bottom boundary (builder-emitted `.quoll-blockquote-outer-close`
  // on the outermost quote's close edge only; unconditional, same rationale as the top).
  ".cm-line.quoll-blockquote-outer-close": blockEdgeGapCorner("bottom"),
  // Nested-quote deeper tint (block-style.ts blockquoteDepthClass). A `> >` /
  // `> > >` line carries `quoll-blockquote-depth-{2,3}` ON TOP of the base
  // .quoll-blockquote class; these override ONLY the fill, deepening it per level
  // so nesting reads visually. color-mix toward the editor FOREGROUND lifts the
  // fill's contrast against the base depth-1 band in BOTH themes (dark fg is
  // light → the band brightens; light fg is dark → it darkens) — either way the
  // nested band stands out more. Same two-class specificity as .quoll-blockquote,
  // so source order (these come AFTER) is what makes the deeper fill win; all
  // other panel props (border / padding / radius / text colour) still come from
  // the base rule. A high-contrast theme sets --quoll-surface-fill: transparent,
  // so the mix stays near-transparent there — nesting leans on the contrast
  // border, matching the base panel's HC treatment. (color-mix precedent:
  // --quoll-selection-fill in styles.css.)
  ".cm-line.quoll-blockquote-depth-2": {
    backgroundColor:
      "color-mix(in srgb, var(--quoll-surface-fill, transparent), var(--vscode-editor-foreground) 7%)",
    "--quoll-quote-ink-mix": "76%",
  },
  ".cm-line.quoll-blockquote-depth-3": {
    backgroundColor:
      "color-mix(in srgb, var(--quoll-surface-fill, transparent), var(--vscode-editor-foreground) 14%)",
    "--quoll-quote-ink-mix": "62%",
  },
  // Callout admonitions (classification in decorations/callout.ts). An OUTERMOST
  // blockquote whose first line is `[!TYPE]` carries `quoll-callout
  // quoll-callout-{type}` on every line (+ `quoll-callout-marker` on the marker row
  // whenever it is visible: revealed, or a titled row concealed down to its title; an
  // untitled marker row is hidden whole when the caret is outside the block).
  // The callout reuses the blockquote panel WHOLESALE — the plain shared
  // --quoll-surface-fill background and the body-column alignment (the transparent
  // 6px/2px border + `background-clip: padding-box`, both inherited from
  // .quoll-blockquote) — and adds ONLY a thin per-type accent bar: a 2px INSET
  // box-shadow painted at the fill's LEFT edge, so the accent sits INSIDE the
  // reading column flush with the fill. A box-shadow (not a coloured border) is
  // used deliberately: colouring the 6px alignment border put the bar in the left
  // gutter OUTSIDE the column, reading as both too thick and as horizontal
  // overflow; the inset shadow lands on the padding-box edge WITHOUT shifting the
  // shared alignment, so line geometry / posAtCoords stay glyph-accurate. The fill
  // is now identical to a normal blockquote (in HC --quoll-surface-fill is
  // transparent, so the accent leans on the box-shadow bar there — matching the
  // depth-class HC handling; VS Code HC is class-based, not OS forced-colors, so
  // the shadow renders). Placed AFTER the depth rules so a nested callout's first
  // line still gets the accent (the box-shadow is orthogonal to the depth fill).
  // Colours are self-adapting VS Code semantic tokens matching GitHub's semantics
  // (note=blue, tip=green, important=purple, warning=amber, caution=red).
  ".cm-line.quoll-callout": { boxShadow: calloutAccentBar },
  ...calloutRuleSet(".cm-line"),
  // The VISIBLE marker line (the `[!TYPE]` line revealed with the caret inside the
  // block, or a titled row concealed down to its title) reads as a header — the accent bar + this weighted marker line carry the callout type,
  // so no per-type emoji badge is painted (it was redundant on the minimal axis).
  ".cm-line.quoll-callout-marker": {
    fontWeight: "600",
  },
  // A CONCEALED UNTITLED marker line (caret OUTSIDE the callout): the
  // callout-marker-conceal StateField replaces the whole `[!TYPE]` row and tags it with
  // this class (a titled row hides only its marker and never carries it).
  // Collapse it to zero height so no blank padded row remains — the `-open` corner
  // rides the first visible body line instead. Copies the five zero-height
  // props of `.quoll-fenced-code-fence-hidden` below. Placed NEXT to that rule but
  // BEFORE it so the fence-hidden rule stays the LAST spec key (its defensive
  // source-order guard); no specificity conflict exists — a concealed marker line
  // is facet-excluded from block-style, so it never co-carries `-open`/padding.
  ".cm-line.quoll-callout-marker-hidden": {
    height: "0",
    minHeight: "0",
    paddingTop: "0",
    paddingBottom: "0",
    lineHeight: "0",
  },
  // A CONCEALED fence row (its ``` content is replaced by fenced-code-reveal, so
  // the line is empty). Collapse it to zero height so no blank padded row remains;
  // the panel's rounded corners + 0.75em vertical padding ride the adjacent BODY
  // line instead (see block-style.ts fencedCodeLineClasses). `line-height: 0`
  // collapses the empty strut; font-size is deliberately NOT set here —
  // copyButtonThemeSpec sets it to 0.9em on this same class so the copy button's
  // em-based sizing matches the revealed state (Codex #2). NO `overflow: hidden` —
  // it would clip the out-of-flow copy button, which extends below this zero-height
  // row to overlay the first body line. `position: relative` is NOT here either —
  // it is owned by copyButtonThemeSpec (the anchor's theme), see below.
  //
  // Kept AFTER the .quoll-blockquote-open/-close rules (Codex #1) as a DEFENSIVE
  // source-order guard. The original concern: a blockquote-NESTED fence's
  // collapsed row carrying BOTH this class AND quoll-blockquote-open/-close,
  // whose 8px vertical padding has EQUAL specificity (.cm-line.<class>) —
  // CodeMirror emits theme rules in object-key order, so this rule's `padding*: 0`
  // only wins by coming later. Since the blockquote edge migration (block-style.ts)
  // now moves -open/-close OFF a concealed boundary fence onto the adjacent visible
  // body line, that co-occurrence no longer happens — so this ordering is now
  // belt-and-suspenders (kept for defence, and because the pure-fenced collapsed
  // row's padding zeroing is unconditional regardless).
  ".cm-line.quoll-fenced-code-fence-hidden": {
    height: "0",
    minHeight: "0",
    paddingTop: "0",
    paddingBottom: "0",
    lineHeight: "0",
  },
};

export const quollBlockStyleTheme = EditorView.theme(blockStyleThemeSpec);

// Bullet-list marker dot (bullet-marker-reveal.ts). The provider marks the raw
// `-`/`*`/`+` glyph with `.quoll-bullet-marker` on every bullet line the caret
// is NOT on; this hides the glyph and paints a round dot in its place. An
// EditorView.theme (NOT styles.css) so it beats CM's unlayered baseTheme /
// syntax-highlight rules on the same span — see the header note on
// blockStyleThemeSpec. Display-only: the glyph byte stays in the document and
// its advance width is preserved (color: transparent keeps the glyph box), so
// the content column and list-hang-indent geometry never shift between the
// dotted and revealed (caret-on) states.
//
// Dot colour is the Quoll-owned --quoll-bullet-marker token (styles.css): the
// existing accent green on dark, a brighter green on light (chosen 2026-07-02
// via Chrome design preview + user pick), re-pointed to the host accent in
// high-contrast. Exported as a plain object so
// cm-decoration-bullet-marker-theme.test.ts pins the contract directly
// (EditorView.theme returns an opaque Extension); real-pixel geometry + per-theme
// colour are verified in the real editor (happy-dom has no layout).
// Exported for tests.
export const bulletMarkerThemeSpec = {
  ".quoll-bullet-marker": {
    // Hide the raw dash/star/plus glyph WITHOUT removing it from layout — the
    // char keeps its advance width, so revealing it (caret-on) never shifts the
    // content column. `position: relative` anchors the ::before marker.
    color: "transparent",
    // Also when a find match recolours the text (searchPanelThemeSpec).
    WebkitTextFillColor: "transparent",
    position: "relative",
    // First-line half of the marker → text gap (list-marker-restyle). The span
    // exists only caret-off (bulletMarkerReveal emits nothing caret-on), so this is
    // auto-gated; the continuation half is the list-hang provider's gap term. The
    // ::before marker is position:absolute, so it does not move with this margin.
    marginRight: "var(--quoll-list-marker-gap, 0px)",
  },
  // Shared ::before positioning for every depth. Shape / size / paint live on the
  // per-depth selectors below so the marker varies by nesting depth (Obsidian-style
  // cue): d1 = filled dot (larger), d2 = hollow dot, d3+ = a dash bar. `left: 0`
  // lands the marker's left edge on the text-column edge (contained; a negative
  // `left` bleeds past it). position:absolute → purely visual, no layout shift, so
  // the raw glyph's advance and the list-hang content column are unchanged.
  ".quoll-bullet-marker::before": {
    content: '""',
    position: "absolute",
    left: "0",
    top: "50%",
    transform: "translateY(-50%)",
    pointerEvents: "none",
  },
  // Depth 1: a filled disc, slightly larger than the pre-restyle 0.34em. Size is
  // the --quoll-bullet-dot-size token (styles.css) so it stays tunable in one place.
  ".quoll-bullet-marker-d1::before": {
    width: "var(--quoll-bullet-dot-size, 0.6em)",
    height: "var(--quoll-bullet-dot-size, 0.6em)",
    borderRadius: "50%",
    backgroundColor: "var(--quoll-bullet-marker, var(--vscode-textLink-foreground))",
  },
  // Depth 2: a hollow disc (outline only) — same footprint as d1, no fill.
  ".quoll-bullet-marker-d2::before": {
    width: "var(--quoll-bullet-dot-size, 0.6em)",
    height: "var(--quoll-bullet-dot-size, 0.6em)",
    borderRadius: "50%",
    backgroundColor: "transparent",
    border:
      "var(--quoll-bullet-hollow-border, 2px) solid var(--quoll-bullet-marker, var(--vscode-textLink-foreground))",
    boxSizing: "border-box",
  },
  // Depth 3 and deeper: a short dash bar (a horizontal rule, not a disc) — a
  // geometry-stable glyph substitute, same philosophy as the checkbox tick.
  ".quoll-bullet-marker-d3::before": {
    width: "var(--quoll-bullet-dash-width, 0.5em)",
    height: "var(--quoll-bullet-dash-height, 2px)",
    borderRadius: "1px",
    backgroundColor: "var(--quoll-bullet-marker, var(--vscode-textLink-foreground))",
  },
};

export const quollBulletMarkerTheme = EditorView.theme(bulletMarkerThemeSpec);

// Heading vertical rhythm (heading-rhythm.ts). The ViewPlugin marks every
// rhythm-eligible heading line (top-level, not line 1, not in a frontmatter
// zone) with `.quoll-heading-rhythm-{level}`, so a per-LEVEL top inset adds
// Notion-style breathing room ABOVE the heading. Lives in this EditorView.theme
// (NOT styles.css) for the SAME reason as .quoll-list-hang: only an unlayered,
// editor-scoped CM theme beats CM's baseTheme `.cm-line { padding: 0 2px 0 6px }`,
// and the two-class `.cm-line.quoll-heading-rhythm-*` selector outranks that base
// `.cm-line` on specificity. `padding-top` (not margin) keeps the gap INSIDE the
// line box CodeMirror measures, so click→caret geometry stays accurate. The `em`
// tokens resolve against the BODY font (heading font-size lives on the token
// spans via HighlightStyle, not on `.cm-line`). Per-level values are tokenised on
// :root (styles.css), grouping h4-h6 like quollHighlightSpec; the inline fallback
// keeps the declaration valid if the token is ever absent. Display-only — the
// Markdown bytes never change. Exported as a plain spec so
// cm-decoration-heading-rhythm.test.ts pins the contract (EditorView.theme
// returns an opaque Extension), like bulletMarkerThemeSpec.
// Exported for tests.
export const headingRhythmThemeSpec = {
  ".cm-line.quoll-heading-rhythm-1": {
    paddingTop: "var(--quoll-heading-space-1, 1.2em)",
  },
  ".cm-line.quoll-heading-rhythm-2": {
    paddingTop: "var(--quoll-heading-space-2, 1em)",
  },
  ".cm-line.quoll-heading-rhythm-3": {
    paddingTop: "var(--quoll-heading-space-3, 0.75em)",
  },
  // h4/h5/h6 share one tighter token — they render at body font-size, so a single
  // smaller inset reads consistently (mirrors quollHighlightSpec grouping them).
  ".cm-line.quoll-heading-rhythm-4, .cm-line.quoll-heading-rhythm-5, .cm-line.quoll-heading-rhythm-6":
    {
      paddingTop: "var(--quoll-heading-space-4, 0.5em)",
    },
};

export const quollHeadingRhythmTheme = EditorView.theme(headingRhythmThemeSpec);

// Completed-task CONTENT mute (checkbox-completed-tint feature). task-checkbox-reveal.ts
// emits a Decoration.mark carrying `.quoll-task-completed-content` over a checked task's
// content span (marker line, caret off it). This recedes the text to a muted ink so
// incomplete items dominate. An EditorView.theme (NOT styles.css) so it is pinnable as an
// exported spec object (bulletMarkerThemeSpec precedent). It overrides the INHERITED
// content foreground for plain text; coloured syntax tokens inside a completed item (e.g. a
// link) keep their own token colour — plain body text is the dominant case and this mutes
// it. DELIBERATELY colour-only — NO line-through: the approved design mutes, it does not
// strike. Ink is the Quoll-owned --quoll-completed-ink token (styles.css theme blocks; HC
// keeps full foreground).
//
// INSIDE A QUOTE / CALLOUT PANEL this rule never reaches a glyph: the `t.quote` highlight
// span (Prec.high) nests INSIDE this mark and paints every text run with QUOTE_INK, so a
// completed item there reads at quote-ink level and its AA contrast is QUOTE_INK's job, not
// this token's. Pinned by cm-task-completed-content-panel-nesting.test.ts.
// Exported for tests.
export const taskCompletedContentThemeSpec = {
  ".quoll-task-completed-content": {
    color: "var(--quoll-completed-ink, var(--vscode-descriptionForeground, inherit))",
  },
};

export const quollTaskCompletedContentTheme = EditorView.theme(taskCompletedContentThemeSpec);

// Copy-code button overlay for fenced code blocks (fenced-code-copy-button.ts).
// Separate EditorView.theme (not styles.css) for the same reason as
// blockStyleThemeSpec: it must beat CodeMirror's UNLAYERED baseTheme `.cm-line`
// rules, and only another unlayered, editor-scoped CM theme can. The button is
// position:absolute and the open fence line is position:relative, so the button
// anchors to the panel's top-right corner. The button is out of flow; height
// invariance of the open fence line (accounting for CM's inline `.cm-widgetBuffer`)
// is confirmed by the real-browser smoke. Exported as a plain spec so
// cm-fenced-code-copy-button.test.ts can pin the contract.
// Shared hover-BG for the two fenced-code panel controls — the copy button
// (copyButtonThemeSpec) and the "Show N more lines" collapse toggle
// (collapseToggleThemeSpec) — so the pair reads as a set. Single source of truth for
// the hover tint (never duplicate the literal). The FOREGROUND is no longer shared: the
// header controls (copy button + language label) keep this neutral foreground, while the
// collapse toggle is link-coloured (user decision 2026-10-08). None of the fenced controls
// carries the shared --quoll-control-rest-opacity dim (A11Y-12): on the light header
// surface (#e4ebf8) VS Code's foreground is 5.17:1 at full opacity and falls to 2.41:1 at
// 0.6; the label needs roughly 0.95 opacity to reach 4.5:1, so no meaningful rest dim survives. Their de-emphasis is
// the host's secondary UI ink itself (`foreground` is #616161 against #000000 editor text
// in Default Light), which the theme author keeps legible on widget surfaces.
const fencedControlForeground = "var(--vscode-foreground)";

// High Contrast (A11Y-11): VS Code registers `toolbar.hoverBackground` as null for both HC
// kinds, so the background fallback is `transparent` rather than an invented tint (white
// at 10% was invisible on hc-light's white canvas). HC hover is instead the workbench's
// own toolbar affordance, copied from its CSS: a 1px dashed `toolbar.hoverOutline`
// (= contrastActiveBorder under both HC kinds, null under dark/light, so outside HC the
// declaration is invalid at computed-value time and no outline paints). Hover-only via
// `:not(:focus-visible)`, so it never replaces a keyboard focus ring.
const fencedControlHoverBackground = "var(--vscode-toolbar-hoverBackground, transparent)";
const fencedControlHoverOutline = {
  outline: "1px dashed var(--vscode-toolbar-hoverOutline)",
  outlineOffset: "-1px",
};

// Exported for tests.
export const copyButtonThemeSpec = {
  // The open fence line is the panel's top row; making it the positioning
  // context lets the absolutely-positioned button pin to the panel top-right.
  ".cm-line.quoll-fenced-code-open": {
    position: "relative",
  },
  // The COLLAPSED open fence line still hosts the copy-button widget DOM (it is
  // anchored by document position at the open fence line.from). Keep it a
  // positioning context so the absolutely-positioned button still pins to the
  // panel's top-right after the row collapses to zero height. Same `position:
  // relative` the revealed `.quoll-fenced-code-open` line carries above.
  //
  // `font-size: 0.9em` matches the revealed open fence line (which inherits
  // `.quoll-fenced-code { font-size: 0.9em }`): the button's geometry (top/right/
  // padding/svg) is em-based, so without this the collapsed line would inherit the
  // ~1em body size and the button would resize/shift ~10% each time the caret
  // enters/leaves the fence (Codex #2). Safe for the collapse — `line-height: 0`
  // (blockStyleThemeSpec) keeps the empty line box at zero regardless of font-size.
  ".cm-line.quoll-fenced-code-fence-hidden": {
    position: "relative",
    fontSize: "0.9em",
  },
  // Icon-only button: the bare Lucide glyph with NO resting background — inline-flex
  // centres the SVG; the glyph is sized in em so it tracks the panel font. The
  // resting state is the bare icon in the secondary foreground (no opacity dim — see
  // fencedControlForeground); the boxed affordance (borderRadius fill) appears only on
  // hover/focus, so at rest the button reads as an icon, not a bordered box.
  //
  // `backgroundColor: transparent` is set EXPLICITLY, not merely omitted: this is a
  // real `<button>`, and the VS Code webview injects a default `button { background:
  // var(--vscode-button-background) }` rule. Omitting the property here would let
  // that default paint the primary-button fill at rest — so the icon-only look
  // requires actively neutralising it, exactly as the sibling webview buttons
  // (.quoll-outline-toggle / .quoll-switch-editor-toggle) each set their own
  // explicit `background`.
  //
  // `appearance/border/boxShadow: none` neutralise the resting EDGE for the same
  // reason: a native `<button>` carries a raised-key bevel (native `appearance`) and
  // the injected default may add a `border`/`box-shadow`. Left un-reset, that edge
  // highlight gives the bare icon a heavier "raised key" weight at rest. The boxed
  // affordance is meant to appear only on hover/focus (the tint below), so the
  // resting button must read as a flat icon — hence explicitly stripping all three.
  ".quoll-copy-button": {
    position: "absolute",
    top: "0.3em",
    right: "0.4em",
    zIndex: "1",
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    padding: "0.2em",
    color: fencedControlForeground,
    appearance: "none",
    backgroundColor: "transparent",
    border: "none",
    boxShadow: "none",
    borderRadius: "4px",
    cursor: "pointer",
    userSelect: "none",
  },
  ".quoll-copy-button svg": {
    display: "block",
    width: "0.85em",
    height: "0.85em",
  },
  // Pin the wrapper's positioning to static EXPLICITLY: it hosts the
  // absolutely-positioned button, which must anchor to the `.quoll-fenced-code-open`
  // panel row — NOT the wrapper. A later `position: relative`/`absolute` here would
  // silently make the wrapper the button's positioning context and break that anchor.
  // (display is left at the span default — inline — so the wrapper adds no layout.)
  ".quoll-copy-button-wrap": {
    position: "static",
  },
  // Visually-hidden live region carrying the SR-only copy result ("Copied" /
  // "Copy failed"). The canonical sr-only clip: off-screen to sighted users but
  // still in the accessibility tree so its text mutations are announced. Absolute
  // (out of flow) so it never disturbs the collapsed open-fence row's zero height.
  ".quoll-copy-status": {
    position: "absolute",
    width: "1px",
    height: "1px",
    padding: "0",
    margin: "-1px",
    overflow: "hidden",
    clip: "rect(0, 0, 0, 0)",
    whiteSpace: "nowrap",
    border: "0",
  },
  ".quoll-copy-button:hover, .quoll-copy-button:focus-visible": {
    backgroundColor: fencedControlHoverBackground,
  },
  ".quoll-copy-button:hover:not(:focus-visible)": fencedControlHoverOutline,
  // `--quoll-success-ink` is declared in the LIGHT theme block only (A11Y-16): Light+
  // ships testing-iconPassed as #73c991, ~1.4:1 on the hovered light header (~1.7:1 at rest). Dark and both HC
  // kinds leave it undeclared and keep VS Code's own success colour.
  ".quoll-copy-button.is-copied": {
    color:
      "var(--quoll-success-ink, var(--vscode-testing-iconPassed, var(--vscode-button-foreground, var(--vscode-foreground))))",
  },
  ".quoll-copy-button.is-copy-failed": {
    color: "var(--vscode-errorForeground, var(--vscode-foreground))",
  },
};

export const quollCopyButtonTheme = EditorView.theme(copyButtonThemeSpec);

// ChatGPT-style header bar for LANGUAGE-TAGGED, writable fenced blocks. Gated on
// the block-style `quoll-fenced-code-has-language` class (writable + non-empty
// plain language only — see block-style.ts), so language-less / read-only blocks
// stay bare. The visible open line reserves header height as top padding and paints
// the bar on its OWN background layer — a linear-gradient over the panel fill, with
// a hard stop at the header height + a 1px hairline stop — so the bar ALWAYS paints
// behind the code text (no pseudo-element / z-index stacking to reason about) and
// the reserved padding keeps code below the strip. The icon+language label (left)
// and copy button (right) anchor at the open-fence offset with z-index:1 and float
// above the bar. Fill + hairline REUSE the shared --quoll-surface-header /
// --quoll-surface-border chrome tokens (same header surface as GFM table headers;
// theme-complete across dark/light/high-contrast) — no new colour token.
//
// Conceal/reveal geometry: in the revealed state the controls share the open fence
// line's padding box with the bar → aligned. In the concealed state the controls
// sit in the zero-height `-fence-hidden` row while the bar rides the migrated
// first-body-line; that row lacks the line's transparent alignment borders, so
// three re-add rules restore it: two `:has(+ …)` selector lists — one per control
// (copy button, label) — for the vertical gap-y offset (see concealedGapAnchor),
// plus one descendant rule for the label's 6px horizontal column inset. Together
// they land the fence-hidden controls on the strip in both states (PR #246
// adjacency precedent). Separate EditorView.theme for the same unlayered-override
// reason as copyButtonThemeSpec; exported plain so the picker suite pins the
// contract.

/** Selector for a CONCEALED open fence's header controls that must be pushed back
 *  down by the panel's EXTERNAL --quoll-block-gap-y top border.
 *
 *  Why the offset exists: the panel fill uses `background-clip: padding-box`, so a
 *  visible open edge carrying blockEdgeGapCorner's transparent top border paints its
 *  surface --quoll-block-gap-y BELOW its border box. The concealed anchor is the
 *  zero-height `-fence-hidden` row, which sits at that border box's TOP and has no
 *  such border of its own — so an absolute `top` on it resolves against a datum
 *  --quoll-block-gap-y too high, and the control hangs out over the panel's rounded
 *  top edge. Adding the gap back restores the same inset the revealed state gets for
 *  free (its anchor IS the bordered line).
 *
 *  Why the condition is the GAP BORDER, not the language tag: the border is emitted
 *  by whichever `-outer-open` class marks the panel's true outer boundary, and both
 *  spellings resolve the SAME --quoll-block-gap-y token via blockEdgeGapCorner — a
 *  top-level fenced panel gets `quoll-fenced-code-outer-open`, a blockquote-nested one
 *  gets `quoll-blockquote-outer-open` instead (block-style.ts suppresses fenced
 *  outer-open inside a quote). The language tag has nothing to do with it, so gating
 *  on `-has-language` left every BARE block — and every blockquote-nested block, tagged
 *  or not — uncorrected. Real-pixel evidence for all of these states:
 *  test/webview-browser/fenced-header-bar.browser.test.ts.
 *
 *  A selector LIST (not a compound) is what keeps this safe from double-counting: the
 *  two classes are mutually exclusive on a fenced open edge, and even if they were not,
 *  matching two branches applies the one declaration once. Requiring
 *  `.quoll-fenced-code-open` on the adjacent line keeps the match to a fenced panel's
 *  own migrated header line rather than any neighbouring outer-open block. */
const concealedGapAnchor = (control: string): string =>
  [".quoll-fenced-code-outer-open", ".quoll-blockquote-outer-open"]
    .map(
      (outerOpen) =>
        `.cm-line.quoll-fenced-code-fence-hidden:has(+ .cm-line.quoll-fenced-code-open${outerOpen}) ${control}`
    )
    .join(", ");

// Explicitly typed (the sibling specs infer): the two computed template-literal
// keys below make TS infer a UNION of per-key value shapes, each padding the other
// keys' properties with `?: undefined`, which no longer satisfies StyleSpec's index
// signature. The annotation states the shape the spec has always had.
// Exported for tests.
export const fencedHeaderBarThemeSpec: Record<string, Record<string, string>> = {
  ".cm-line.quoll-fenced-code-open.quoll-fenced-code-has-language": {
    // Self-sufficient positioning context (do NOT rely on copyButtonThemeSpec's).
    position: "relative",
    // Reserve the strip ABOVE the code: header height + normal block breathing room.
    // Three-class selector (0,3,0) outranks base .quoll-fenced-code-open (0,2,0).
    paddingTop: "calc(var(--quoll-fenced-header-height, 2.1em) + var(--quoll-block-pad-y, 12px))",
    // Bar painted on the line's own background layer (over the navy fill, clipped to
    // the padding box like the fill): opaque header surface down to the header
    // height, a 1px hairline, then transparent (code area keeps the panel fill).
    backgroundImage:
      "linear-gradient(var(--quoll-surface-header, var(--vscode-editorWidget-background)) 0, var(--quoll-surface-header, var(--vscode-editorWidget-background)) calc(var(--quoll-fenced-header-height, 2.1em) - 1px), var(--quoll-surface-border, var(--vscode-contrastBorder, transparent)) calc(var(--quoll-fenced-header-height, 2.1em) - 1px), var(--quoll-surface-border, var(--vscode-contrastBorder, transparent)) var(--quoll-fenced-header-height, 2.1em), transparent var(--quoll-fenced-header-height, 2.1em))",
  },
  // BODYLESS tagged block: the open fence line IS the whole panel. Collapse it to a
  // compact header-height bar — drop the reserved code strip (no code below) and the
  // empty concealed content (line-height 0). The four-class selector (0,4,0) beats
  // the has-language paddingTop rule (0,3,0). The close fence row collapses via the
  // shared -fence-hidden rule.
  ".cm-line.quoll-fenced-code-open.quoll-fenced-code-has-language.quoll-fenced-code-header-only": {
    paddingTop: "var(--quoll-fenced-header-height, 2.1em)",
    paddingBottom: "0",
    lineHeight: "0",
  },
  // Collapse CM's inline widget-buffer (height:1em placeholder for the picker/copy
  // point widgets) on the header-only bar, so the bar is exactly the header height
  // with no empty strut below the strip. The widgets are absolutely positioned, so
  // zeroing the buffer does not affect them.
  ".cm-line.quoll-fenced-code-header-only .cm-widgetBuffer": {
    height: "0",
  },
  // The picker label is READING-mode chrome: hidden by default so a language-less
  // block shows no "Plain text" label AND an editing/revealed block (raw ```lang
  // shown) shows no duplicate header. It is un-hidden only when its line is the
  // header carrier — the concealed `-fence-hidden` row (bodied block) or the
  // has-language fence line (bodyless block). Copy button is separate (always on).
  ".quoll-language-picker-label": {
    display: "none",
  },
  // Shown as the LEFT header label, full header height so the select text centres in
  // the bar. NO font-size override — it inherits the line's 0.9em, the same context
  // the gradient height resolves in, so label and strip heights match.
  ".cm-line.quoll-fenced-code-fence-hidden .quoll-language-picker-label.is-labeled, .cm-line.quoll-fenced-code-has-language .quoll-language-picker-label.is-labeled":
    {
      display: "block",
      position: "absolute",
      top: "0",
      left: "0.55em",
      height: "var(--quoll-fenced-header-height, 2.1em)",
      zIndex: "1",
      maxWidth: "calc(100% - 4em)", // reserve room for the copy button on the right
      color: fencedControlForeground,
    },
  // Decorative square-code icon overlaid on the select's LEFT padding, click-through.
  ".quoll-language-picker-label.is-labeled .quoll-language-picker-icon": {
    position: "absolute",
    left: "0",
    top: "50%",
    transform: "translateY(-50%)",
    width: "1em",
    height: "1em",
    pointerEvents: "none",
  },
  // Dropdown-affordance chevron overlaid on the select's RIGHT padding, click-through.
  ".quoll-language-picker-label.is-labeled .quoll-language-picker-caret": {
    position: "absolute",
    right: "0",
    top: "50%",
    transform: "translateY(-50%)",
    width: "0.85em",
    height: "0.85em",
    pointerEvents: "none",
  },
  // Labelled select: fills the wrapper (whole area clickable, so clicking the icon or
  // caret opens the dropdown), box chrome stripped so it reads as a label; padding
  // clears the icon (left) + caret (right); capped + clipped so a long exotic language
  // never reaches the copy button. `lineHeight: normal` is explicit AFTER `font:
  // inherit` (the shorthand resets it) so the concealed `-fence-hidden` row's
  // `line-height: 0` cannot be re-inherited and clip the glyph. `box-sizing:
  // border-box` keeps the width:100% + L/R padding inside the wrapper (this is the
  // one property the removed floating base `.quoll-language-picker` rule used to
  // supply — folded here so the labelled select's box model is self-contained).
  ".quoll-language-picker-label.is-labeled .quoll-language-picker": {
    position: "static",
    display: "block",
    boxSizing: "border-box",
    width: "100%",
    height: "100%",
    minWidth: "0",
    maxWidth: "100%",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    appearance: "none",
    border: "none",
    backgroundColor: "transparent",
    color: "inherit",
    font: "inherit",
    lineHeight: "normal",
    paddingLeft: "1.5em",
    paddingRight: "1.15em",
    margin: "0",
    cursor: "pointer",
    opacity: "1",
  },
  // Concealed-state alignment. The `-fence-hidden` row lacks the line's transparent
  // alignment borders, so absolute offsets resolve to the row's raw left / top edge.
  //   - VERTICAL: {@link concealedGapAnchor} — the offset follows the GAP BORDER, not
  //     the language tag (a bare block's panel carries the same border).
  //   - HORIZONTAL: the revealed line's 6px transparent left border insets the label;
  //     a plain (non-blockquote) fence-hidden row has none, so re-add the column
  //     inset. A BLOCKQUOTE-nested fence-hidden row ALREADY carries the blockquote's
  //     6px transparent border (same --quoll-column-inset-left token), so it must NOT
  //     re-add it (double-count → the nested label drifts ~6px right) — hence
  //     :not(.quoll-blockquote).
  [concealedGapAnchor(".quoll-copy-button")]: {
    top: "calc(0.3em + var(--quoll-block-gap-y, 8px))",
  },
  [concealedGapAnchor(".quoll-language-picker-label.is-labeled")]: {
    top: "var(--quoll-block-gap-y, 8px)",
  },
  ".cm-line.quoll-fenced-code-fence-hidden:not(.quoll-blockquote) .quoll-language-picker-label.is-labeled":
    {
      left: "calc(0.55em + var(--quoll-column-inset-left, 6px))",
    },
};

export const quollFencedHeaderBarTheme = EditorView.theme(fencedHeaderBarThemeSpec);

// "Show more" / "Show less" collapse bar for long fenced code blocks AND long top-level
// blockquotes. One shared renderer (collapse/collapse-toggle-widget.ts) builds both bars;
// each client widget supplies its own class names (`.quoll-fenced-collapse-*` /
// `.quoll-blockquote-collapse-*`). Separate EditorView.theme (not styles.css) for
// the same reason as copyButtonThemeSpec: it must beat CodeMirror's UNLAYERED
// baseTheme `.cm-line` rules. The bar is a full-width clickable row that blends
// with its panel (same navy surface tint as .cm-line.quoll-fenced-code) so it
// reads as part of the block. The toggle is link-coloured at FULL opacity — there is no
// resting dim (see collapseToggle). Exported as a plain spec so
// cm-fenced-code-collapse.test.ts and cm-blockquote-collapse.test.ts can pin the
// contract. Height/placement are verified in the real-browser harness (not assertable
// in happy-dom).
// The rounded, padded footer edge shared by the collapse bar's TWO footer states —
// the collapsed "Show more" bar AND the expanded "Show less" bar when it is the panel's
// visible bottom. Both are the panel's TRUE bottom, so they draw the same bottom edge as
// the .cm-line.quoll-fenced-code-close true-bottom rule: the rounded/padded blockEdgeCorner
// PLUS the external --quoll-block-gap-y gap (blockEdgeGapCorner). The gap spread second
// overrides blockEdgeCorner's non-compensated radii with the gap-compensated ones and adds
// the transparent borderBottom; paddingBottom survives from blockEdgeCorner. Both footer
// keys reference this const, so the three footers can never drift. The interior seam (a
// code row ABOVE an expanded bar) is un-rounded separately below and carries NO gap.
const collapseBarFooterCorner = {
  ...blockEdgeCorner("bottom"),
  ...blockEdgeGapCorner("bottom"),
};

// The bar / toggle / svg style objects are shared BY REFERENCE between the fenced
// (`.quoll-fenced-collapse-*`) and blockquote (`.quoll-blockquote-collapse-*`) selector
// families — one object, two keys — so the two bars cannot drift apart.
const collapseBar = {
  backgroundColor:
    "var(--quoll-surface-fill, var(--vscode-textCodeBlock-background, rgba(255, 255, 255, 0.05)))",
  // Body-text-column alignment: mirror the .cm-line.quoll-fenced-code inset so the
  // bar's fill lines up with the code panel above it (without this the bar — a
  // block widget that is NOT a .cm-line — would keep its full-width fill and jut
  // 6px/2px past the inset panel). Same transparent-border + background-clip trick
  // as the fenced-code panel: it insets the paint without touching the widget's
  // getBoundingClientRect HEIGHT (left/right borders add no vertical height; the
  // `margin:0` block-widget invariant is about VERTICAL height). See the shared
  // rationale on .quoll-blockquote.
  borderLeft: "var(--quoll-column-inset-left, 6px) solid transparent",
  borderRight: "var(--quoll-column-inset-right, 2px) solid transparent",
  backgroundClip: "padding-box",
  paddingLeft: "var(--quoll-block-pad-x, 16px)",
  paddingRight: "var(--quoll-block-pad-x, 16px)",
};
const collapseToggle = {
  display: "inline-flex",
  alignItems: "center",
  gap: "0.35em",
  padding: "0.15em 0.4em",
  margin: "0.1em 0",
  fontSize: "0.85em",
  fontFamily: "var(--vscode-font-family, sans-serif)",
  // Link colour at FULL opacity for both bars (user decision 2026-10-08): link colour
  // at the 0.6 resting dim would fall under 4.5:1. Hover/focus keeps the shared
  // hover background, applied instantly (no transition: opacity is fixed at 1).
  color: "var(--vscode-textLink-foreground, var(--vscode-foreground))",
  background: "none",
  border: "none",
  borderRadius: "4px",
  cursor: "pointer",
  opacity: "1",
};
const collapseToggleHover = {
  opacity: "1",
  backgroundColor: fencedControlHoverBackground,
};
const collapseToggleSvg = {
  display: "block",
  width: "1em",
  height: "1em",
};

const collapseBarSeamUnround = {
  borderBottomLeftRadius: "0",
  borderBottomRightRadius: "0",
  paddingBottom: "0",
  borderBottom: "0",
};

// Exported for tests.
export const collapseToggleThemeSpec = {
  ".quoll-fenced-collapse-bar": collapseBar,
  // Blockquote bar: the shared bar plus the divider's top spacing. The spacing is
  // padding-top on the ROOT (not a margin on the ::before): a margin could collapse out
  // of the widget root and desynchronise CodeMirror's height map, which measures block
  // widgets by their border box.
  ".quoll-blockquote-collapse-bar": { ...collapseBar, paddingTop: "0.5em" },
  // Hairline divider between the quote text and the toggle, blockquote-only. A ::before
  // inside the padding box, so it is inset by --quoll-block-pad-x (clear of a callout's
  // accent bar) in both the collapsed and the expanded state.
  ".quoll-blockquote-collapse-bar::before": {
    content: '""',
    display: "block",
    borderTop: "1px solid color-mix(in srgb, var(--vscode-foreground) 22%, transparent)",
    marginBottom: "0.3em",
  },
  // COLLAPSED-state footer: in the collapsed state the closing fence line falls
  // inside the Decoration.replace concealed range (recordFor in
  // collapse/line-collapse-field.ts, fed by fencedCollapseTarget.blockFor), so this
  // "Show more" bar is the panel's visible bottom. It reads as a finished rounded
  // panel via the shared footer corner. State class (`-collapsed`) toggled by the
  // shared renderer (renderCollapseBar, collapse/collapse-toggle-widget.ts) for BOTH
  // the fenced and the blockquote bar.
  //
  // The collapsed conceal range (fencedBlockGeometry.collapseTo → CollapseBlock.collapseTo)
  // EXTENDS over the closing fence line, so a caret parked ON the closing fence counts
  // as inside the concealed region and AUTO-EXPANDS the block (the same auto-unfold a
  // caret on a hidden body line triggers — no new rebuild trigger; the existing
  // selectionEntersCollapsed fast path fires because the block-replace now covers the
  // fence). A collapsed block therefore can NEVER simultaneously show this rounded
  // Show-more footer AND a revealed rounded `.quoll-fenced-code-close` below it: the
  // transient double-round is structurally impossible, not merely tolerated.
  ".quoll-fenced-collapse-bar-collapsed": collapseBarFooterCorner,
  ".quoll-blockquote-collapse-bar-collapsed": collapseBarFooterCorner,
  // EXPANDED-state footer. The "Show less" bar is a `side:1` block widget planted
  // AFTER the last body line (recordFor / toggleDecoration in
  // collapse/line-collapse-field.ts, at concealTo), so the row directly
  // BELOW it is the closing fence — which is either REVEALED (caret in the block, its
  // ``` row carries a rounded `.quoll-fenced-code-close`) or CONCEALED (caret out, its
  // row collapses to the zero-height `.quoll-fenced-code-fence-hidden` and block-style
  // migrates `-close` UP onto the last body line, i.e. the row ABOVE the bar). The
  // earlier design assumed the rounded closing edge always sat BELOW the bar, but in
  // the concealed (caret-out) case — the DEFAULT after "Show more" — it migrates ABOVE
  // it, leaving the square bar jutting under the rounded panel (the reported bug).
  //
  // Fix, driven purely by the rendered adjacency (no field↔block-style coupling): make
  // the bar the rounded footer UNLESS a revealed closing fence sits directly below it
  // (then that fence is the footer and the bar stays a flat interior row). `:has(+ …)`
  // reads the next rendered sibling; the bar and its neighbours are direct .cm-content
  // children with no interposed .cm-widgetBuffer (verified in the browser harness), so
  // the adjacency combinator is reliable. Covers unclosed blocks too (no closing fence
  // below → the bar always rounds). Real-pixel geometry + dark/light verified in the
  // browser harness (happy-dom has no layout — fenced-collapse precedent).
  ".quoll-fenced-collapse-bar:not(.quoll-fenced-collapse-bar-collapsed):not(:has(+ .cm-line.quoll-fenced-code-close))":
    collapseBarFooterCorner,
  // A blockquote's expanded bar is ALWAYS the panel's footer (a quote has no closing
  // fence row below the widget), so no adjacency gate is needed.
  ".quoll-blockquote-collapse-bar:not(.quoll-blockquote-collapse-bar-collapsed)":
    collapseBarFooterCorner,
  // …and when the bar IS that footer, the last body line directly above it must NOT
  // also round OR carry the external gap — otherwise block-style's migrated `-close`
  // (caret-out) and this bar both round + gap, double-rounding/gapping an interior row.
  // Un-round + un-gap exactly the code row that sits immediately above an expanded
  // (non-collapsed) bar. Keyed on `-close` (NOT `-outer-close`): the migrated close row
  // always carries `-close`, and keying on `-close` also covers the fenced→quote-below
  // case where the row has `-close` but no `-outer-close`. This is a WIDGET-adjacency
  // read (reliable) — it is NOT one of the removed line-panel-membership `:not(...)`
  // gates. `borderBottom: "0"` suppresses the now-UNCONDITIONAL `.quoll-fenced-code-
  // outer-close` gap here so the bar footer owns it; this rule's specificity (2 classes +
  // `:has(arg)`) beats that plain 2-class gap rule. Higher specificity than block-style's
  // base `.cm-line.quoll-fenced-code-close`, so the un-round wins too.
  ".cm-line.quoll-fenced-code-close:has(+ .quoll-fenced-collapse-bar:not(.quoll-fenced-collapse-bar-collapsed))":
    collapseBarSeamUnround,
  // Mirrors the fenced `-close:has(+ bar)` rule above for the quote's last row.
  ".cm-line.quoll-blockquote-close:has(+ .quoll-blockquote-collapse-bar:not(.quoll-blockquote-collapse-bar-collapsed))":
    collapseBarSeamUnround,
  // …and when the quote ends in a CONCEALED nested closing fence, block-style migrates
  // `-close` one line up and a zero-height hidden fence row sits between that row and the
  // bar, so the rule above (direct adjacency) misses it. Skip over the hidden row.
  ".cm-line.quoll-blockquote-close:has(+ .cm-line.quoll-fenced-code-fence-hidden + .quoll-blockquote-collapse-bar:not(.quoll-blockquote-collapse-bar-collapsed))":
    collapseBarSeamUnround,
  ".quoll-fenced-collapse-toggle": collapseToggle,
  ".quoll-blockquote-collapse-toggle": collapseToggle,
  ".quoll-fenced-collapse-toggle:hover, .quoll-fenced-collapse-toggle:focus-visible":
    collapseToggleHover,
  ".quoll-blockquote-collapse-toggle:hover, .quoll-blockquote-collapse-toggle:focus-visible":
    collapseToggleHover,
  ".quoll-fenced-collapse-toggle:hover:not(:focus-visible)": fencedControlHoverOutline,
  ".quoll-blockquote-collapse-toggle:hover:not(:focus-visible)": fencedControlHoverOutline,
  ".quoll-fenced-collapse-toggle svg": collapseToggleSvg,
  ".quoll-blockquote-collapse-toggle svg": collapseToggleSvg,
  // Callout accent on the blockquote bar: same shadow + per-type colours as the rows
  // (shared consts above). Lives HERE, not in blockStyleThemeSpec, whose last key is pinned.
  ".quoll-blockquote-collapse-bar.quoll-callout": { boxShadow: calloutAccentBar },
  ...calloutRuleSet(".quoll-blockquote-collapse-bar"),
};

export const quollCollapseToggleTheme = EditorView.theme(collapseToggleThemeSpec);

// Find widget (cm/find-widget.ts) + match highlighting. An EditorView.theme (NOT
// styles.css) BY NECESSITY: CodeMirror injects its panel and search baseThemes
// UNLAYERED, and styles.css is fully @layer-scoped — a layered rule can never
// beat an unlayered baseTheme declaration regardless of specificity (see
// styles.css cascade note). EditorView.theme is also unlayered AND beats
// baseTheme in CM's cascade. Colours come from --vscode-* tokens; for the matches
// some are made opaque, and black or white is computed from one where the theme
// sets no colour. Sizes follow VS Code's own find widget (419px wide, 25px fields,
// 22px buttons).
const findControlFocusRing = {
  outline: "1px solid var(--vscode-focusBorder)",
  outlineOffset: "-1px",
};

/** Left to assistive tech, where the widget is too narrow to show it. */
const findVisuallyHidden = {
  position: "absolute",
  width: "1px",
  height: "1px",
  clipPath: "inset(50%)",
};

const findMatchHighlightFill =
  "var(--vscode-editor-findMatchHighlightBackground, rgba(234, 92, 0, 0.33))";
const opaque = (color: string) => `rgb(from ${color} r g b / 1)`;
// Black or white, whichever reads better on `color`. The two have equal contrast
// (4.58:1) at relative luminance 0.179, so the better one never has less.
// `infinity` makes it a switch: with any finite slope, a colour close enough to
// the turning point gets a tone in between, close to its own.
const inkLevel = (white: number) => `clamp(0, (0.179 - y) * infinity, ${white})`;
const inkOn = (color: string) =>
  `color(from ${color} xyz-d65 ${inkLevel(0.9505)} ${inkLevel(1)} ${inkLevel(1.089)})`;
const OTHER_MATCH = ".cm-searchMatch:not(.cm-searchMatch-selected)";
// What takes a match's text colour: everything inside it but selected text and the
// code block controls, which have their own. Named one by one, because
// contenteditable=false does not tell controls from text: a rendered entity has it,
// and so has the whole content of a read-only document. Chained `:not()`s, because
// style-mod splits a selector at every comma.
const MATCH_TEXT =
  ":not(.quoll-secondary-selection):not(.quoll-copy-button-wrap *):not(.quoll-language-picker-label):not(.quoll-language-picker-label *)";

const searchPanelThemeSpec = {
  // The widget floats: with only the widget in it, the panel strip has no height,
  // border or fill of its own. (Go to line, a .cm-dialog, still gets a full strip.)
  ".cm-panels-top": { containerType: "inline-size" },
  ".cm-panels-top:not(:has(.cm-dialog))": {
    borderBottom: "none",
    backgroundColor: "transparent",
    // Under the outline sidebar (styles.css, 6), which slides over the corner
    // the widget reaches in a narrow window. CodeMirror's own value is 300.
    zIndex: "5",
  },
  ".quoll-find-widget": {
    position: "absolute",
    top: "calc(100% + 4px)",
    // Clear of the corner buttons on both sides (styles.css: 12px inset + 26px),
    // which stay clickable while the widget is open.
    right: "46px",
    width: "min(419px, calc(100% - 92px))",
    boxSizing: "border-box",
    display: "grid",
    gridTemplateColumns: "18px minmax(0, 1fr) auto",
    columnGap: "3px",
    rowGap: "3px",
    padding: "3px 4px",
    backgroundColor: "var(--vscode-editorWidget-background, var(--vscode-editor-background))",
    color: "var(--vscode-editorWidget-foreground, var(--vscode-editor-foreground))",
    border:
      "1px solid var(--vscode-widget-border, var(--vscode-editorWidget-border, var(--vscode-panel-border, #888)))",
    borderRadius: "4px",
    boxShadow: "0 0 8px 2px var(--vscode-widget-shadow, transparent)",
    fontFamily: "var(--vscode-font-family)",
    fontSize: "12px",
    lineHeight: "normal",
  },
  // Beats the display values below, which would otherwise undo `hidden`.
  ".quoll-find-widget [hidden]": { display: "none" },
  // Rows share the widget's grid, so both fields end at the same edge.
  ".quoll-find-row": { display: "contents" },
  ".quoll-find-field": {
    gridColumn: "2",
    position: "relative",
    display: "flex",
    alignItems: "center",
    gap: "2px",
    height: "25px",
    boxSizing: "border-box",
    paddingRight: "2px",
    color: "var(--vscode-input-foreground, inherit)",
    backgroundColor: "var(--vscode-input-background, transparent)",
    border: "1px solid var(--vscode-input-border, var(--vscode-editorWidget-border, #888))",
    borderRadius: "2px",
  },
  ".quoll-find-field:has(.quoll-find-input:focus)": findControlFocusRing,
  ".quoll-find-field:has(.quoll-find-input[aria-invalid])": {
    borderColor: "var(--vscode-inputValidation-errorBorder, var(--vscode-errorForeground))",
    outlineColor: "var(--vscode-inputValidation-errorBorder, var(--vscode-errorForeground))",
  },
  ".quoll-find-input": {
    flex: "1 1 80px",
    minWidth: "0",
    height: "23px",
    boxSizing: "border-box",
    padding: "0 4px",
    border: "none",
    outline: "none",
    background: "transparent",
    color: "inherit",
    font: "inherit",
    fontSize: "13px",
  },
  ".quoll-find-input::placeholder": {
    color: "var(--vscode-input-placeholderForeground)",
    opacity: "1",
  },
  // Drops over whatever is below the field, as VS Code's input message does.
  ".quoll-find-error": {
    display: "none",
    position: "absolute",
    top: "100%",
    left: "-1px",
    right: "-1px",
    zIndex: "1",
    padding: "4px 6px",
    overflowWrap: "anywhere",
    color: "var(--vscode-inputValidation-errorForeground, var(--vscode-editorWidget-foreground))",
    backgroundColor:
      "var(--vscode-inputValidation-errorBackground, var(--vscode-editorWidget-background))",
    border: "1px solid var(--vscode-inputValidation-errorBorder, var(--vscode-errorForeground))",
  },
  ".quoll-find-field:focus-within [aria-invalid] ~ .quoll-find-error": { display: "block" },
  // With the replace row open that would cover it. The error is then placed
  // against the widget instead of the field: below it, where the notice goes.
  // (No effect in the narrow layout below, where the error itself is static.)
  ".quoll-find-replace-toggle[aria-expanded=true] ~ .quoll-find-row .quoll-find-field": {
    position: "static",
  },
  ".quoll-find-button": {
    flex: "none",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    width: "22px",
    height: "22px",
    padding: "0",
    boxSizing: "border-box",
    border: "1px solid transparent",
    borderRadius: "5px",
    background: "transparent",
    color: "var(--vscode-icon-foreground, inherit)",
    font: "inherit",
    cursor: "pointer",
  },
  ".quoll-find-button:hover": {
    backgroundColor: "var(--vscode-toolbar-hoverBackground, transparent)",
    // Set only under High Contrast, where the hover fill is not.
    outline: "1px dashed var(--vscode-toolbar-hoverOutline, transparent)",
    outlineOffset: "-1px",
  },
  ".quoll-find-button:focus-visible": findControlFocusRing,
  ".quoll-find-replace-toggle": {
    gridColumn: "1",
    gridRow: "1 / span 2",
    alignSelf: "stretch",
    width: "18px",
    height: "auto",
  },
  ".quoll-find-replace-toggle[aria-expanded=true] svg": { transform: "rotate(90deg)" },
  ".quoll-find-options": { display: "flex", gap: "2px" },
  ".quoll-find-option": {
    width: "20px",
    height: "20px",
    borderRadius: "3px",
    color: "inherit",
  },
  ".quoll-find-option:hover": {
    backgroundColor:
      "var(--vscode-inputOption-hoverBackground, var(--vscode-toolbar-hoverBackground, transparent))",
  },
  ".quoll-find-option[aria-pressed=true]": {
    color: "var(--vscode-inputOption-activeForeground, inherit)",
    backgroundColor: "var(--vscode-inputOption-activeBackground, transparent)",
    borderColor: "var(--vscode-inputOption-activeBorder, var(--vscode-focusBorder))",
  },
  ".quoll-find-whole-word": {
    textDecoration: "underline",
    textUnderlineOffset: "3px",
  },
  ".quoll-find-actions": {
    gridColumn: "3",
    display: "flex",
    alignItems: "center",
    gap: "3px",
    height: "25px",
  },
  ".quoll-find-count": {
    minWidth: "69px",
    boxSizing: "border-box",
    paddingLeft: "2px",
    whiteSpace: "nowrap",
  },
  ".quoll-find-no-results .quoll-find-count": { color: "var(--vscode-errorForeground)" },
  // A live region, so it is always rendered and only its box comes and goes.
  // Below the widget, where it hides no control in any layout.
  ".quoll-find-notice": {
    position: "absolute",
    top: "100%",
    left: "-1px",
    right: "-1px",
  },
  ".quoll-find-notice:not(:empty)": {
    padding: "4px 6px",
    color: "var(--vscode-inputValidation-warningForeground, var(--vscode-editorWidget-foreground))",
    backgroundColor:
      "var(--vscode-inputValidation-warningBackground, var(--vscode-editorWidget-background))",
    border:
      "1px solid var(--vscode-inputValidation-warningBorder, var(--vscode-editorWidget-border, #888))",
  },
  // Narrow: the count gives up its reserved width to the Find field.
  "@container (max-width: 459px)": {
    ".quoll-find-count": {
      minWidth: "0",
      // "? of 19999+"; only a larger index is cut short.
      maxWidth: "73px",
      overflow: "hidden",
      textOverflow: "ellipsis",
    },
  },
  // Too narrow to fit between the corner buttons: sit below them at full width,
  // with the buttons under their field. Whatever still does not fit on a line
  // wraps, so every control stays reachable down to a sliver of a column.
  "@container (max-width: 379px)": {
    ".quoll-find-widget": {
      top: "calc(100% + 38px)",
      right: "4px",
      width: "calc(100% - 8px)",
      gridTemplateColumns: "18px minmax(0, 1fr)",
    },
    ".quoll-find-field": { height: "auto", flexWrap: "wrap" },
    ".quoll-find-options": { flexWrap: "wrap", paddingBottom: "1px" },
    // In the flow: dropped down, the error would cover the buttons below the
    // field, and the notice could end below a short pane.
    ".quoll-find-error, .quoll-find-notice:not(:empty)": {
      position: "static",
      flex: "1 0 100%",
      gridColumn: "1 / -1",
      boxSizing: "border-box",
      maxHeight: "18vh",
      overflowY: "auto",
      overflowWrap: "anywhere",
    },
    ".quoll-find-count": { maxWidth: "none" },
    ".quoll-find-actions": { gridColumn: "2", height: "auto", flexWrap: "wrap" },
  },
  // Beside a pinned outline: the count is left to screen readers (VS Code drops
  // it in its narrow widget too).
  "@container (max-width: 219px)": {
    ".quoll-find-count": findVisuallyHidden,
  },
  // A pinned outline can leave as little as a fifth of a 220px editor group.
  // Under 73px the toggle's column would cut the input below 30px, so the
  // toggle gets its own row. Messages have no readable width left: the field's
  // border shows that there is one, its tooltip and assistive tech have the text.
  "@container (max-width: 72px)": {
    ".quoll-find-widget": {
      right: "2px",
      width: "calc(100% - 4px)",
      padding: "3px 1px",
      gridTemplateColumns: "minmax(0, 1fr)",
    },
    ".quoll-find-replace-toggle": { gridRow: "auto", width: "auto", height: "22px" },
    ".quoll-find-field, .quoll-find-actions": { gridColumn: "1" },
    ".quoll-find-error, .quoll-find-notice:not(:empty)": findVisuallyHidden,
    // Dashed: some themes (High Contrast) give errors the same colour.
    ".quoll-find-widget:has(.quoll-find-notice:not(:empty)) .quoll-find-field:has([main-field])": {
      border:
        "1px dashed var(--vscode-inputValidation-warningBorder, var(--vscode-editorWarning-foreground, currentColor))",
      outline: "none",
    },
  },
  // Every match gets the theme's tint plus an edge, and the current one a solid
  // fill plus a thicker edge: some themes give both almost the same faint tint
  // (Dark 2026), and most set no border. `outline` because it moves no text and
  // paints over neighbouring fills. CodeMirror's match mark is the outermost
  // element, so a match over bold, link or code text still has one edge.
  ".cm-searchMatch": {
    backgroundColor: findMatchHighlightFill,
    borderRadius: "2px",
    outline: `1px solid var(--vscode-editor-findMatchHighlightBorder, ${opaque(findMatchHighlightFill)})`,
    outlineOffset: "-1px",
    // For the !important reset in styles.css; no override when the theme sets none.
    "--quoll-ink-override": "var(--vscode-editor-findMatchHighlightForeground)",
  },
  ".cm-searchMatch-selected": {
    "--quoll-find-match-fill": opaque(
      "var(--vscode-editor-findMatchBackground, rgba(234, 92, 0, 0.66))"
    ),
    "--quoll-ink-override": `var(--vscode-editor-findMatchForeground, ${inkOn("var(--quoll-find-match-fill)")})`,
    backgroundColor: "var(--quoll-find-match-fill)",
    outline: `2px solid var(--vscode-editor-findMatchBorder, ${inkOn("var(--vscode-editor-background, #fff)")})`,
    outlineOffset: "0",
  },
  // Inline code and ==highlight== have fills that would hide the match's.
  [`.cm-searchMatch .${TOK_FILLED_CLASS}`]: {
    backgroundColor: "transparent",
    boxShadow: "none",
  },
  // The solid fill can be any colour, so neither syntax colours nor dimmed marks
  // are safe on it.
  [`.cm-searchMatch-selected, .cm-searchMatch-selected ${MATCH_TEXT}`]: {
    color: "var(--quoll-ink-override)",
  },
  ".cm-searchMatch-selected .quoll-syntax-reveal": { opacity: "1" },
  // Only when the theme sets it: a var() fallback could not say "keep the syntax
  // colour".
  "@container style(--vscode-editor-findMatchHighlightForeground)": {
    [`${OTHER_MATCH}, ${OTHER_MATCH} ${MATCH_TEXT}`]: {
      color: "var(--vscode-editor-findMatchHighlightForeground)",
    },
  },
  // The current match is exactly a selected range, so its fill already shows the
  // selection. Drawn on top, the selection would tint the fill and hide the edge.
  ".cm-searchMatch-selected::selection, .cm-searchMatch-selected *::selection": {
    backgroundColor: "transparent",
  },
  // Same for the selections Quoll draws when every match is selected. Forced
  // colours keep them: the fill is gone there.
  "@media (forced-colors: none)": {
    ".cm-searchMatch.cm-searchMatch-selected .quoll-secondary-selection": {
      backgroundImage: "none",
      color: "inherit",
      "--quoll-ink-override": "inherit",
    },
  },
  // highlightSelectionMatches() injects a hardcoded baseTheme with
  // `.cm-selectionMatch { backgroundColor: "#99ff7780" }` (fixed green).
  // Override it here with the VS Code selection-highlight token so the colour
  // stays on-theme in dark/light/High Contrast modes.
  ".cm-selectionMatch": {
    backgroundColor: "var(--vscode-editor-selectionHighlightBackground, rgba(173, 214, 255, 0.15))",
  },
  // When a selectionMatch sits inside a searchMatch the base already provides
  // `transparent`; repeat it here so this theme wins regardless of load order.
  ".cm-searchMatch .cm-selectionMatch": {
    backgroundColor: "transparent",
  },
};

export const quollSearchPanelTheme = EditorView.theme(searchPanelThemeSpec);
