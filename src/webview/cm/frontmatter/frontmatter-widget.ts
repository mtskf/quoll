// Read-only block widget that renders a file-leading YAML frontmatter fence as
// an accessible "metadata block" in place of its source lines. C8a is the pure
// projection (read-only, byte-identical round-trip); C8b adds click-to-reveal:
// a LEFT mousedown on the widget dispatches revealFrontmatterAt so the user can
// edit the raw source. The field makes the span atomic so the caret skips it.
//
// Render: a clean, all-top-level `key: value` body becomes a semantic <dl> of
// <dt>/<dd> rows (the structure the C8 a11y roll-up audits). Anything more
// complex (comments, nested mappings, sequences, anchors/tags/aliases, flow-led
// or block-scalar lines, inline-comment values) falls back to a faithful <pre>
// of the raw body — flattening complex YAML into a <dl> would show the user a
// different structure than their (preserved) source. role="region" + aria-label
// live on the root either way.
//
// sameAs() (the base's `eq`) is keyed on `slice` AND `canWrite`: same source at
// the same place (frontmatter is always at offset 0) reuses the DOM, but a
// writability flip must rebuild because the writability-gated aria-description
// (below) is baked into the DOM — without `canWrite` in the identity, a
// read-only flip (a config-only reconfigure that never changes the
// doc/selection) would leave the stale hint on a block that can no longer be
// revealed. `body` is a pure function of `slice`, so it need not participate in
// sameAs().

import type { EditorView } from "@codemirror/view";

import { t } from "../../l10n.js";
import { QuollWidget } from "../widget-base.js";
import { revealFrontmatterAt } from "./reveal-state.js";

export interface FrontmatterRow {
  readonly key: string;
  readonly value: string;
}

export type ParsedFrontmatter = { kind: "pairs"; rows: FrontmatterRow[] } | { kind: "raw" };

// A clean top-level scalar mapping line. The grammar is deliberately NARROW —
// wrong `raw` is safe (a faithful <pre>), wrong `pairs` misrepresents structure
// — so anything uncertain falls back to raw (a YAML parser is out of scope, so
// we restrict the accepted grammar instead of patching exceptions). The KEY must
// be a plain identifier: starts with an ASCII alnum/`_`, then word chars, spaces,
// dots, hyphens — which rejects EVERY YAML indicator-led line in one stroke:
// block sequences (`- `), complex keys (`? `), flow collections (`{a: b}`,
// `[1,2]`), anchors (`&x`), aliases (`*x`), tags (`!!str`), comments (`#`), and
// quoted keys (`"k"`). A colon then a space-prefixed value (or nothing) follows.
// The value may hold U+2028 / U+2029, which `.` does not match, so the match can fail
// after the spaces: `(?![ \t])` then keeps a long run of them linear, because the value
// is not retried from every space.
const CLEAN_PAIR = /^([A-Za-z0-9_][\w .-]*):(?:[ \t]+(?![ \t])(.*))?$/;
// VALUES are kept verbatim (so `key: {a: b}`, `key: [a, b]`, `url: https://x#frag`
// stay pairs — flow collections render fine as a one-line string) EXCEPT when the
// value would misrender as a different structure: a value that STARTS with a YAML
// node indicator — `#` (comment), `&` (anchor), `*` (alias), `!` (tag) — or carries
// an inline ` #`/`\t#` comment, or opens a block scalar (`|`/`>` with any optional
// chomp/indent indicator, e.g. `|`, `>-`, `|2-`) → raw. `^[|>]` matches the whole
// block-scalar family without enumerating the indicator suffixes.
const VALUE_RAW = /^[#&*!]|[ \t]#|^[|>]/;

// Exported for tests.
export function parseFrontmatter(body: string): ParsedFrontmatter {
  const rows: FrontmatterRow[] = [];
  for (const rawLine of body.split("\n")) {
    const line = rawLine.replace(/\r$/, "");
    if (line.trim() === "") {
      continue; // blank lines are insignificant
    }
    const match = CLEAN_PAIR.exec(line);
    if (!match) {
      return { kind: "raw" };
    }
    const value = (match[2] ?? "").trim();
    if (VALUE_RAW.test(value)) {
      return { kind: "raw" };
    }
    rows.push({ key: match[1].trim(), value });
  }
  if (rows.length === 0) {
    return { kind: "raw" }; // empty / whitespace-only body
  }
  return { kind: "pairs", rows };
}

export class FrontmatterBlockWidget extends QuollWidget {
  readonly widgetName = "FrontmatterBlockWidget";

  constructor(
    /** Raw frontmatter body (between the fences). */
    readonly body: string,
    /** Full source slice `---\n…\n---` — part of the sameAs() key. */
    readonly slice: string,
    /** Whether reveal-to-edit can actually succeed (isWritable — reveal-state.ts).
     *  Part of the sameAs() key so a writability flip rebuilds the DOM and refreshes
     *  the writability-gated aria-description. */
    readonly canWrite: boolean
  ) {
    super();
  }

  protected sameAs(other: QuollWidget): boolean {
    return (
      other instanceof FrontmatterBlockWidget &&
      other.slice === this.slice &&
      other.canWrite === this.canWrite
    );
  }

  protected render(view: EditorView, signal: AbortSignal): HTMLElement {
    // Root carries the `quoll-block` marker (margin:0 measurement invariant);
    // vertical breathing room is padding, never vertical margin. (The horizontal
    // text-column inset IS a margin — the compound `.quoll-block.quoll-frontmatter-block`
    // rule in styles.css — safe because horizontal margin never touches CM's
    // vertical height map.)
    const root = document.createElement("div");
    root.className = "quoll-block quoll-frontmatter-block";
    root.setAttribute("role", "region");
    root.setAttribute("aria-label", t("Document metadata"));
    // Discoverability hint (a11y M3): the reveal-to-edit action has a pointer
    // affordance (mousedown below) but no on-element keyboard control — by design,
    // the caret model is the canonical keyboard route (arrow into the atomic block
    // to reveal; see frontmatter-reveal-keymap.ts). Advertise that route to SR
    // users via aria-description so the region isn't announced as a dead end. This
    // is display-only ARIA: zero Markdown/write impact.
    //
    // Only advertise it when the reveal can actually succeed: revealFrontmatterAt()
    // (and the reveal state machine) are a silent no-op on a read-only document
    // (isWritable — reveal-state.ts), so gating on the SAME authority keeps the
    // announced affordance in lockstep with real behaviour instead of promising an
    // edit route that dead-ends. `canWrite` is captured at construction from that
    // same authority (frontmatter-field.ts), so a writability flip recreates the
    // widget with a fresh value rather than leaving this hint stale.
    if (this.canWrite) {
      root.setAttribute(
        "aria-description",
        t("Move the caret into this block to reveal and edit the source.")
      );
    }

    // C8b: click-to-edit. The widget renders only when the field is COLLAPSED,
    // so a LEFT mousedown here always means "reveal". Land the caret at line-2
    // start — the first editable body line, or the closer line for an empty body
    // (`---\n---`). The `: 0` branch is dead-code defence: detect.ts returns null
    // for < 2 lines, so a collapsed widget (which only exists when a span was
    // detected) always has >= 2 lines. `view` is now a required parameter of the
    // base's `render` (QuollWidget), so it is always present here.
    root.addEventListener(
      "mousedown",
      (event) => {
        // Left button only — right/middle clicks must reach the context menu
        // and must not consume the event (same rule and rationale as
        // `handleLinkMouseDown` in cm/link-handlers.ts).
        if (event.button !== 0) {
          return;
        }
        event.preventDefault();
        const anchor = view.state.doc.lines >= 2 ? view.state.doc.line(2).from : 0;
        // preventDefault on mousedown also suppresses the browser's focus transfer to
        // the contenteditable, so a click made while focus sits outside the editor
        // would land a caret the user cannot type into: take focus ourselves. Only on
        // a successful reveal — a read-only no-op must not pull focus into the view.
        if (revealFrontmatterAt(view, anchor)) {
          view.focus();
        }
      },
      { signal }
    );

    const parsed = parseFrontmatter(this.body);
    if (parsed.kind === "pairs") {
      const dl = document.createElement("dl");
      dl.className = "quoll-frontmatter-list";
      for (const row of parsed.rows) {
        const dt = document.createElement("dt");
        dt.textContent = row.key;
        const dd = document.createElement("dd");
        dd.textContent = row.value;
        dl.appendChild(dt);
        dl.appendChild(dd);
      }
      root.appendChild(dl);
    } else {
      const pre = document.createElement("pre");
      pre.className = "quoll-frontmatter-raw";
      pre.textContent = this.body;
      root.appendChild(pre);
    }

    return root;
  }

  ignoreEvent(): boolean {
    return true;
  }
}
