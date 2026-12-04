import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { EditorSelection, EditorState } from "@codemirror/state";
import { Decoration, type DecorationSet } from "@codemirror/view";
import { describe, expect, it, vi } from "vitest";
import { MAX_HREF_LENGTH } from "../../../src/shared/protocol.js";
import { linkReveal } from "../../../src/webview/cm/decorations/link-reveal.js";
import type { BuildContext } from "../../../src/webview/cm/decorations/types.js";
import { fullTree } from "../helpers/full-tree.js";

function ctx(doc: string, selection: EditorSelection): BuildContext {
  const state = EditorState.create({
    doc,
    selection,
    extensions: [markdown({ base: markdownLanguage })],
  });
  return {
    state,
    selection: state.selection,
    visibleRanges: [{ from: 0, to: state.doc.length }],
    tree: fullTree(state),
  };
}

const EMPTY_REPLACE = Decoration.replace({});

function decosOf(
  set: DecorationSet
): Array<{ from: number; to: number; kind: string; class?: string }> {
  const out: Array<{ from: number; to: number; kind: string; class?: string }> = [];
  const iter = set.iter();
  while (iter.value !== null) {
    const spec = iter.value.spec as { class?: string };
    // "hide" means an actual empty Decoration.replace — the only thing that
    // removes the source text from the rendering. Anything else unknown is
    // "other", so a stray Decoration.mark({}) can never pass as a hide.
    const kind =
      spec.class === "quoll-syntax-reveal"
        ? "reveal"
        : spec.class === "quoll-link-clickable"
          ? "clickable"
          : iter.value.eq(EMPTY_REPLACE)
            ? "hide"
            : "other";
    out.push({ from: iter.from, to: iter.to, kind, class: spec.class });
    iter.next();
  }
  return out;
}

describe("linkReveal — inline link form [text](url)", () => {
  it("HIDES every syntax mark when caret is outside the link", () => {
    // Doc: "see [link](https://example.com) end"
    //       0   4    10                    32 ...
    // Caret outside the link.
    const doc = "see [link](https://example.com) end";
    const built = linkReveal.build(ctx(doc, EditorSelection.single(0)));
    const decos = decosOf(built);
    // Expect 5 HIDEs (for `[`, `]`, `(`, `URL`, `)`) + 1 clickable marker.
    expect(decos.filter((d) => d.kind === "hide").length).toBe(5);
    expect(decos.filter((d) => d.kind === "clickable").length).toBe(1);
    expect(decos.filter((d) => d.kind === "reveal").length).toBe(0);
  });

  it("REVEALS every syntax mark when caret is inside the link", () => {
    const doc = "see [link](https://example.com) end";
    // Caret inside the link text (between `[` and `]`).
    const built = linkReveal.build(ctx(doc, EditorSelection.single(6)));
    const decos = decosOf(built);
    expect(decos.filter((d) => d.kind === "reveal").length).toBe(5);
    expect(decos.filter((d) => d.kind === "hide").length).toBe(0);
    // The clickable marker drops when REVEALED — the user is editing, not
    // clicking.
    expect(decos.filter((d) => d.kind === "clickable").length).toBe(0);
  });

  it("uses the outer Link node range as reveal-trigger (caret at closing `)` reveals)", () => {
    const doc = "[link](https://x)";
    // Caret at the position of the closing `)` — should still reveal because
    // the boundary-inclusive intersection matches the inline-mark contract.
    const built = linkReveal.build(ctx(doc, EditorSelection.single(doc.length)));
    expect(decosOf(built).filter((d) => d.kind === "reveal").length).toBe(5);
  });

  it("decorates each LinkMark / URL child with the correct ranges", () => {
    // Doc layout (length 14):
    //   `[a](https://x)` → [ a ] ( https://x )
    //   pos:               0   2 3            13
    // To keep the caret OUTSIDE the link's boundary-inclusive trigger
    // range, append a trailing paragraph and place the caret inside it
    // — the earlier draft's `EditorSelection.single(20)` on the bare
    // doc threw at EditorState.create because 20 > doc.length = 14.
    const doc2 = "[a](https://x)\n\nparagraph";
    const built2 = linkReveal.build(
      ctx(doc2, EditorSelection.single(doc2.indexOf("paragraph") + 3))
    );
    const hides = decosOf(built2).filter((d) => d.kind === "hide");
    // Expected hide ranges (sorted by `from`):
    //   `[` at [0, 1)
    //   `]` at [2, 3)
    //   `(` at [3, 4)
    //   URL  at [4, 13)
    //   `)` at [13, 14)
    expect(hides.map((d) => [d.from, d.to])).toEqual([
      [0, 1],
      [2, 3],
      [3, 4],
      [4, 13],
      [13, 14],
    ]);
  });

  it("emits the clickable marker over the link's inline content range (not the syntax marks)", () => {
    const doc = "[link text](https://example.com)\n\nparagraph";
    const built = linkReveal.build(ctx(doc, EditorSelection.single(doc.indexOf("paragraph") + 3)));
    const clickable = decosOf(built).filter((d) => d.kind === "clickable");
    expect(clickable.length).toBe(1);
    // Inline content [`link text`] is between `[` (pos 0) and `]` (pos 10),
    // so the content range is [1, 10).
    expect(clickable[0]?.from).toBe(1);
    expect(clickable[0]?.to).toBe(10);
  });

  it("skips reference-form links ([text][ref], [text][], [text]) — no URL child", () => {
    const doc = "[ref][def]\n\n[def]: https://example.com\n\nparagraph";
    const built = linkReveal.build(ctx(doc, EditorSelection.single(doc.indexOf("paragraph") + 3)));
    // Reference use-sites have no URL child; the provider emits no
    // decorations on them. The LinkReference DEFINITION is a separate
    // node type; URL validation belongs to render/open sinks.
    expect(decosOf(built).filter((d) => d.kind === "hide" || d.kind === "reveal")).toEqual([]);
  });

  it("skips images (`![alt](url)` — Image node, not Link — C7 owns image reveal)", () => {
    const doc = "![alt](https://example.com)\n\nparagraph";
    const built = linkReveal.build(ctx(doc, EditorSelection.single(doc.indexOf("paragraph") + 3)));
    expect(decosOf(built).filter((d) => d.kind === "hide" || d.kind === "reveal")).toEqual([]);
  });

  it("handles multiple links on the same line independently", () => {
    // Caret at position 0 — outside both links (position 0 is the very
    // start, which is at the boundary of the first link's `[`. By the
    // boundary-inclusive intersect rule, that boundary REVEALS the first
    // link. So move caret AFTER the second link instead.
    const doc2 = "[a](https://x) and [b](https://y)\n\nparagraph";
    const built = linkReveal.build(
      ctx(doc2, EditorSelection.single(doc2.indexOf("paragraph") + 3))
    );
    // Each link emits 5 HIDEs + 1 clickable → 12 total decorations.
    const decos = decosOf(built);
    expect(decos.filter((d) => d.kind === "hide").length).toBe(10);
    expect(decos.filter((d) => d.kind === "clickable").length).toBe(2);
  });

  it("multi-cursor: each caret independently reveals its own link", () => {
    const doc = "[a](https://x) and [b](https://y) end";
    const sel = EditorSelection.create([
      EditorSelection.cursor(1), // inside first link
      // No caret inside second link; second stays HIDDEN.
    ]);
    const built = linkReveal.build(ctx(doc, sel));
    const decos = decosOf(built);
    // First link: 5 REVEAL. Second link: 5 HIDE + 1 clickable.
    expect(decos.filter((d) => d.kind === "reveal").length).toBe(5);
    expect(decos.filter((d) => d.kind === "hide").length).toBe(5);
    expect(decos.filter((d) => d.kind === "clickable").length).toBe(1);
  });

  it("respects visibleRanges (drops decorations outside the supplied window)", () => {
    const doc = "[a](https://x) and [b](https://y)";
    const state = EditorState.create({
      doc,
      selection: EditorSelection.single(doc.length),
      extensions: [markdown({ base: markdownLanguage })],
    });
    // Visible window covers only the first link (positions [0, 14)).
    const built = linkReveal.build({
      state,
      selection: state.selection,
      visibleRanges: [{ from: 0, to: 14 }],
      tree: fullTree(state),
    });
    const decos = decosOf(built);
    // First link emits 5 reveal (caret intersects via boundary-inclusive
    // at doc.length; the second link sits outside [0, 14) so the iterate
    // walk does not enter it).
    // Actually doc.length=33; the boundary-inclusive intersect would put
    // BOTH links into REVEAL. But the second link sits at [19, 33), so its
    // range overlaps [0, 14) only by NOT overlapping at all — second link
    // is OUTSIDE the visible window.
    // Therefore only the first link's 5 marks emit.
    const total = decos.filter((d) => d.kind === "hide" || d.kind === "reveal").length;
    expect(total).toBe(5);
    // Every emitted decoration sits inside [0, 14).
    for (const d of decos) {
      expect(d.from).toBeGreaterThanOrEqual(0);
      expect(d.to).toBeLessThanOrEqual(14);
    }
  });
});

describe("linkReveal — the clickable marker tracks actionability", () => {
  // The pointer cursor is a promise that the click does something. These pin
  // the equivalence: marker present ⟺ tryOpenLinkAt acts on the click.
  function clickableCount(doc: string): number {
    // Caret at 0 with the doc prefixed by "see " keeps every link HIDDEN
    // (caret-in would drop the marker for an unrelated reason and the
    // assertion would pass vacuously).
    const built = linkReveal.build(ctx(doc, EditorSelection.single(0)));
    return decosOf(built).filter((d) => d.kind === "clickable").length;
  }

  it("marks a routable https link", () => {
    expect(clickableCount("see [t](https://example.com) end")).toBe(1);
  });

  it("marks a routable relative .md link", () => {
    expect(clickableCount("see [t](./notes.md) end")).toBe(1);
  });

  it("does NOT mark a fragment link whose slug matches no heading", () => {
    // Was "does NOT mark a fragment link" — before fragments were routable,
    // this pinned the whole class. It now pins the UNMATCHED case only: this
    // fixture has no `## Section`. The matched case is the next test.
    expect(clickableCount("see [t](#section) end")).toBe(0);
  });

  it("marks a fragment link whose heading exists", () => {
    expect(clickableCount("# Getting Started\n\nsee [jump](#getting-started) end\n")).toBe(1);
  });

  it("withholds the marker when no heading produces the slug", () => {
    expect(clickableCount("# Getting Started\n\nsee [jump](#missing) end\n")).toBe(0);
  });

  it("withholds the marker for a fragment that slugs to nothing", () => {
    expect(clickableCount("# Getting Started\n\nsee [jump](#) end\n")).toBe(0);
  });

  it("marks a relative non-.md link", () => {
    expect(clickableCount("see [t](./photo.png) end")).toBe(1);
  });

  it("does NOT mark an absolute path link", () => {
    expect(clickableCount("see [t](/abs.png) end")).toBe(0);
  });

  it("does NOT mark a blocked scheme", () => {
    expect(clickableCount("see [t](javascript:alert(1)) end")).toBe(0);
  });

  // The remaining two rejection classes. They route through the same shared
  // classifier as the cases above, so they "should" pass by construction —
  // which is exactly the reasoning that lets a class silently regress when
  // someone later special-cases one arm. Pin the observable instead.
  it("does NOT mark an oversize destination", () => {
    const long = `https://example.com/${"a".repeat(MAX_HREF_LENGTH)}`;
    expect(clickableCount(`see [t](${long}) end`)).toBe(0);
  });

  // Percent-encoded structure. The host applies its absolute / backslash /
  // scheme checks to the PERCENT-DECODED path (handle-open-link.ts), so a
  // destination that only looks relative before decoding is dropped there —
  // after the webview has already posted and preventDefault'd, which eats the
  // caret move too. These are the worst dead clicks of the set, and the
  // pointer must not promise them.
  it("does NOT mark a percent-encoded absolute path", () => {
    expect(clickableCount("see [t](%2Fetc.md) end")).toBe(0);
  });

  it("does NOT mark a percent-encoded backslash path", () => {
    expect(clickableCount("see [t](%5Cfoo.md) end")).toBe(0);
  });

  it("does NOT mark a percent-encoded protocol-relative path", () => {
    expect(clickableCount("see [t](%2F%2Fhost.md) end")).toBe(0);
  });

  it("does NOT mark a protocol-relative destination", () => {
    // isAllowedUrl rejects `//host/path` — it looks schemeless but the URL
    // parser resolves it as a remote origin.
    expect(clickableCount("see [t](//evil.example.com/x) end")).toBe(0);
  });

  it("still HIDES the syntax marks of a non-actionable link", () => {
    // Only the cursor changes. The link still renders as prose — withholding
    // the marker must not leak `(#section)` back into the rendered text.
    const built = linkReveal.build(ctx("see [t](#section) end", EditorSelection.single(0)));
    expect(decosOf(built).filter((d) => d.kind === "hide").length).toBe(5);
  });

  it("decodes the destination before classifying", () => {
    // Raw slice `https\://example.com`; only the decoded form is actionable.
    expect(clickableCount("see [t](https\\://example.com) end")).toBe(1);
  });
});

describe("linkReveal — a bare URL as the label", () => {
  // Lezer emits the label's GFM autolink as a `URL` child of the Link too, so
  // only the first URL after the `(` mark is the destination.
  it.each([
    ["[https://a.test](https://b.test)\n\nx", "https://a.test"],
    ["see [https://a.test/p](https://a.test/p) here\n\nx", "https://a.test/p"],
    // Destination on a blockquote continuation line: a QuoteMark sits between
    // the `(` mark and the URL.
    ["> [https://a.test](\n> https://b.test)\n\nx", "https://a.test"],
    ["> > [https://a.test](\n> > https://b.test)\n\nx", "https://a.test"],
  ])("keeps the label visible and marks it clickable: %j", (doc, label) => {
    const decos = decosOf(linkReveal.build(ctx(doc, EditorSelection.single(doc.length))));
    const labelFrom = doc.indexOf(label);
    const labelTo = labelFrom + label.length;
    expect(decos.filter((d) => d.kind === "hide" && d.from < labelTo && labelFrom < d.to)).toEqual(
      []
    );
    // `[`, `]`, `(`, the destination URL, `)`.
    expect(decos.filter((d) => d.kind === "hide").length).toBe(5);
    expect(decos.filter((d) => d.kind === "clickable")).toEqual([
      { from: labelFrom, to: labelTo, kind: "clickable", class: "quoll-link-clickable" },
    ]);
  });

  it("decorates nothing for reference form, even though the label is a URL", () => {
    const doc = "[https://a.test][ref]\n\n[ref]: https://b.test\n\nx";
    const decos = decosOf(linkReveal.build(ctx(doc, EditorSelection.single(doc.length))));
    expect(decos.filter((d) => d.kind === "hide" || d.kind === "clickable")).toEqual([]);
  });
});

/** Total characters requested through a `sliceString` spy: a scan that reads
 *  an off-screen run in one slice is as costly as one that reads it a
 *  character at a time. */
function charsRead(slice: { mock: { calls: unknown[][] } }): number {
  return slice.mock.calls.reduce(
    (sum, [from, to]) =>
      sum + ((to as number | undefined) ?? Number.MAX_SAFE_INTEGER) - (from as number),
    0
  );
}

/** The `sliceString` requests that touch `[lo, hi)` but reach outside the
 *  visible `[from, to)`: a viewport-only build makes none. */
function readsOutside(
  slice: { mock: { calls: unknown[][] } },
  lo: number,
  hi: number,
  visible: { from: number; to: number }
): unknown[][] {
  return slice.mock.calls.filter(([a, b]) => {
    const from = a as number;
    const to = (b as number | undefined) ?? Number.MAX_SAFE_INTEGER;
    return from < hi && to > lo && (from < visible.from || to > visible.to);
  });
}

/** The source as rendered with this provider's hides applied. */
function rendered(doc: string, caret: number): string {
  const hides = decosOf(linkReveal.build(ctx(doc, EditorSelection.single(caret)))).filter(
    (d) => d.kind === "hide"
  );
  let out = "";
  let pos = 0;
  for (const h of hides) {
    out += doc.slice(pos, h.from);
    pos = Math.max(pos, h.to);
  }
  return out + doc.slice(pos);
}

describe('linkReveal — a link title `[text](url "title")`', () => {
  // The title is metadata, not prose: while the link is HIDDEN everything from
  // the end of the destination through the closing `)` must hide, so the line
  // reads `see text end` rather than `see text "My title" end`.
  it.each([
    ['see [text](https://e.com "My title") end', "double-quoted"],
    ["see [text](https://e.com 'My title') end", "single-quoted"],
    ["see [text](https://e.com (My title)) end", "parenthesised"],
    ['see [text](<https://e.com> "My title") end', "angle-bracket destination"],
    ['see [text](https://e.com "My title"   ) end', "padding after the title"],
    ["see [text](https://e.com   ) end", "padding without a title"],
  ])("hides the title while the caret is outside: %j (%s)", (doc) => {
    expect(rendered(doc, 0)).toBe("see text end");
  });

  it.each([
    ['see [text](https://e.com "My title") end'],
    ["see [text](https://e.com 'My title') end"],
    ["see [text](https://e.com (My title)) end"],
    ['see [text](<https://e.com> "My title") end'],
  ])("reveals the whole source while the caret is inside: %j", (doc) => {
    const decos = decosOf(linkReveal.build(ctx(doc, EditorSelection.single(doc.indexOf("text")))));
    expect(decos.filter((d) => d.kind === "hide")).toEqual([]);
    expect(rendered(doc, doc.indexOf("text"))).toBe(doc);
  });

  it("hides exactly the span from the destination's end to the closing `)`", () => {
    const doc = 'see [text](https://e.com "My title") end';
    const urlEnd = doc.indexOf(' "My');
    const close = doc.lastIndexOf(")");
    const hides = decosOf(linkReveal.build(ctx(doc, EditorSelection.single(0)))).filter(
      (d) => d.kind === "hide"
    );
    expect(hides.filter((d) => d.from >= urlEnd && d.to <= close + 1)).toEqual([
      { from: urlEnd, to: close, kind: "hide", class: undefined },
      { from: close, to: close + 1, kind: "hide", class: undefined },
    ]);
  });
});

describe("linkReveal — a title wrapped onto the next line", () => {
  // A replace over a line break is illegal from a ViewPlugin, so the title
  // hides line by line: each row's share of the gap goes, the line break stays,
  // and a continuation row keeps its `>` quote marks (and the whitespace they
  // absorb) for blockquote-reveal to decide on.
  it.each([
    ['[t](u\n"x")\n\np', "t\n\n\np"],
    ['> [t](u\n> "x")\n\np', "> t\n> \n\np"],
    ['> > [t](u\n> > "x")\n\np', "> > t\n> > \n\np"],
    ['> [t](u\n"x")\n\np', "> t\n\n\np"],
    ['[t](u "a\nb")\n\np', "t\n\n\np"],
    ['[t](u\n"x"\n)\n\np', "t\n\n\n\np"],
    ['> [t](u "a\n> b")\n\np', "> t\n> \n\np"],
    // A row's leading indentation stays; the padding after the URL goes.
    ["[t](u \n  )\n\np", "t\n  \n\np"],
    // An indented `>` inside the title is title text, not a quote mark.
    ['[t](u "a\n    > b")\n\np', "t\n    \n\np"],
    // Two wrapped titles in one quote: each keeps its own rows' `> `.
    ['> [a](u\n> "x") [b](v\n> "y")\n\np', "> a\n>  b\n> \n\np"],
  ])("hides the title row by row while the caret is outside: %j", (doc, shown) => {
    expect(rendered(doc, doc.length)).toBe(shown);
    const decos = decosOf(linkReveal.build(ctx(doc, EditorSelection.single(doc.length))));
    for (const d of decos.filter((x) => x.kind === "hide")) {
      expect(doc.slice(d.from, d.to)).not.toContain("\n");
    }
  });

  it("reveals the whole source while the caret is inside", () => {
    const doc = '> [t](u\n> "x")\n\np';
    expect(rendered(doc, doc.indexOf("t"))).toBe(doc);
  });

  it("reads only the rows that meet the visible range", () => {
    // A quoted title thousands of rows long must cost no row read or syntax
    // walk per off-screen row while only its first rows are on screen.
    const doc = `> [t](u "a${"\n> abcd".repeat(10_000)}")\n\np`;
    const base = ctx(doc, EditorSelection.single(doc.length));
    const row2 = base.state.doc.line(2);
    // On screen: row 1 and part of row 2's title text.
    const visibleRanges = [{ from: 0, to: row2.from + 4 }];
    const line = vi.spyOn(base.state.doc, "line");
    const iterate = vi.spyOn(base.tree, "iterate");
    const hides = decosOf(linkReveal.build({ ...base, visibleRanges })).filter(
      (d) => d.kind === "hide"
    );
    expect(line.mock.calls.length).toBeLessThan(10);
    // One walk for the one visible range: the quote marks come from it, with
    // no second scan or per-row lookup.
    expect(iterate.mock.calls.length).toBe(1);
    // The partly visible row hides after its `> `, up to the viewport's end.
    expect(hides.filter((d) => d.from >= row2.from)).toEqual([
      { from: row2.from + 2, to: row2.from + 4, kind: "hide", class: undefined },
    ]);
  });
  it("keeps a row's quote mark when the visible range starts mid-row", () => {
    // Near the end of a long quoted title, the viewport opens inside a row,
    // past its `> `: the hide starts where the viewport does, never on the
    // quote mark the walk did not reach.
    const doc = `> [t](u "a${"\n> abcd".repeat(10_000)}")\n\np`;
    const base = ctx(doc, EditorSelection.single(doc.length));
    const row = base.state.doc.line(9_999);
    const hides = decosOf(
      linkReveal.build({ ...base, visibleRanges: [{ from: row.from + 3, to: row.to }] })
    ).filter((d) => d.kind === "hide");
    expect(hides).toEqual([{ from: row.from + 3, to: row.to, kind: "hide", class: undefined }]);
  });
  it("keeps a row's quote mark when the visible range ends before it", () => {
    // The viewport ends in the indentation before a continuation row's `>`.
    const doc = '> [t](u\n  > "x")\n\np';
    const row = ctx(doc, EditorSelection.single(0)).state.doc.line(2);
    const base = ctx(doc, EditorSelection.single(doc.length));
    const hides = decosOf(
      linkReveal.build({ ...base, visibleRanges: [{ from: row.from, to: row.from + 1 }] })
    ).filter((d) => d.kind === "hide");
    const quoteEnd = row.from + "  > ".length;
    expect(hides.filter((d) => d.from < quoteEnd && d.to > row.from)).toEqual([]);
  });

  it("never covers a quote mark past a viewport inside the indentation", () => {
    // The viewport starts and ends in the indentation before row 2's `>`.
    const doc = '> [t](u\n   > "x")\n\np';
    const base = ctx(doc, EditorSelection.single(doc.length));
    const row = base.state.doc.line(2);
    const hides = decosOf(
      linkReveal.build({ ...base, visibleRanges: [{ from: row.from + 1, to: row.from + 2 }] })
    ).filter((d) => d.kind === "hide");
    const quote = row.from + "   ".length;
    expect(hides.filter((d) => d.from < quote + 2 && d.to > quote)).toEqual([]);
  });

  it("reads no indentation past a viewport that ends inside it", () => {
    const doc = `[t](u "a\n${" ".repeat(100_000)}b")\n\np`;
    const base = ctx(doc, EditorSelection.single(doc.length));
    const row = base.state.doc.line(2);
    const slice = vi.spyOn(base.state.doc, "sliceString");
    const hides = decosOf(
      linkReveal.build({ ...base, visibleRanges: [{ from: row.from, to: row.from + 1 }] })
    ).filter((d) => d.kind === "hide");
    expect(hides).toEqual([]);
    expect(charsRead(slice)).toBeLessThan(100);
    const indent = row.from + 100_000;
    expect(readsOutside(slice, row.from, indent, { from: row.from, to: row.from + 1 })).toEqual([]);
  });

  it("reads no indentation before a viewport that opens inside it", () => {
    const doc = `[t](u "a\n${" ".repeat(100_000)}b")\n\np`;
    const base = ctx(doc, EditorSelection.single(doc.length));
    const row = base.state.doc.line(2);
    const from = row.from + 99_998;
    const slice = vi.spyOn(base.state.doc, "sliceString");
    const hides = decosOf(
      linkReveal.build({ ...base, visibleRanges: [{ from, to: from + 1 }] })
    ).filter((d) => d.kind === "hide");
    // The row is not scanned from its start; the hide is the viewport's span.
    expect(hides).toEqual([{ from, to: from + 1, kind: "hide", class: undefined }]);
    expect(charsRead(slice)).toBeLessThan(100);
    const indent = row.from + 100_000;
    expect(readsOutside(slice, row.from, indent, { from, to: from + 1 })).toEqual([]);
  });

  it("leaves the whitespace after a quote mark that ends where the viewport opens", () => {
    // The caret sits on row 2 after the link, so blockquote-reveal shows that
    // row's `>`; the two spaces after it are its, not the title's.
    const doc = '> [t](u\n>  "x") tail';
    const base = ctx(doc, EditorSelection.single(doc.length));
    const row = base.state.doc.line(2);
    const hides = decosOf(
      linkReveal.build({ ...base, visibleRanges: [{ from: row.from + 1, to: row.to }] })
    ).filter((d) => d.kind === "hide");
    const title = row.from + ">  ".length;
    expect(hides.filter((d) => d.from < title && d.to > row.from + 1)).toEqual([]);
    expect(hides).toContainEqual({ from: title, to: title + 3, kind: "hide", class: undefined });
  });

  it("reads no whitespace after a quote mark past a viewport that ends inside it", () => {
    // The viewport opens at the end of row 2's `>` and ends inside the long
    // run of spaces after it.
    const doc = `> [t](u\n>${" ".repeat(100_000)}"x") tail`;
    const base = ctx(doc, EditorSelection.single(doc.length));
    const row = base.state.doc.line(2);
    const visible = { from: row.from + 1, to: row.from + 2 };
    const slice = vi.spyOn(base.state.doc, "sliceString");
    const hides = decosOf(linkReveal.build({ ...base, visibleRanges: [visible] })).filter(
      (d) => d.kind === "hide"
    );
    expect(hides).toEqual([]);
    expect(readsOutside(slice, row.from + 1, row.from + 100_001, visible)).toEqual([]);
  });

  it("hides the visible rest of an unvisited quote mark's whitespace", () => {
    // The viewport opens at the second space after row 2's `>`: the mark lies
    // outside the walk, so the row hides from the viewport start, the space
    // included (the partly-seen-row edge documented in hideTitleGap).
    const doc = '> [t](u\n>  "x") tail';
    const base = ctx(doc, EditorSelection.single(doc.length));
    const row = base.state.doc.line(2);
    const hides = decosOf(
      linkReveal.build({ ...base, visibleRanges: [{ from: row.from + 2, to: row.to }] })
    ).filter((d) => d.kind === "hide");
    expect(hides).toContainEqual({
      from: row.from + 2,
      to: row.from + 6,
      kind: "hide",
      class: undefined,
    });
  });

  it("clips a single-line title's hide to a viewport inside it", () => {
    const doc = '[t](u "abc") tail';
    const base = ctx(doc, EditorSelection.single(doc.length));
    const b = doc.indexOf("b");
    const hides = decosOf(
      linkReveal.build({ ...base, visibleRanges: [{ from: b, to: b + 1 }] })
    ).filter((d) => d.kind === "hide");
    expect(hides).toEqual([{ from: b, to: b + 1, kind: "hide", class: undefined }]);
  });

  it("reads no source for a link that only touches the viewport's edge", () => {
    for (const [doc, visible] of [
      ["[a](b)END", { from: 6, to: 9 }],
      ["END[a](b)", { from: 0, to: 3 }],
    ] as const) {
      const base = ctx(doc, EditorSelection.single(0));
      const slice = vi.spyOn(base.state.doc, "sliceString");
      const decos = decosOf(linkReveal.build({ ...base, visibleRanges: [visible] }));
      expect(decos).toEqual([]);
      expect(slice.mock.calls).toEqual([]);
    }
  });

  it("reads no source for a link off screen on a partly visible row", () => {
    const doc = `${"[a](b) ".repeat(1_000)}END`;
    const base = ctx(doc, EditorSelection.single(0));
    const slice = vi.spyOn(base.state.doc, "sliceString");
    // Count the syntax nodes the provider's walk enters.
    let entered = 0;
    const iterate = base.tree.iterate.bind(base.tree);
    vi.spyOn(base.tree, "iterate").mockImplementation((spec) =>
      iterate({
        ...spec,
        enter: (node) => {
          entered += 1;
          return spec.enter(node);
        },
      })
    );
    linkReveal.build({ ...base, visibleRanges: [{ from: doc.length - 3, to: doc.length }] });
    expect(slice.mock.calls.length).toBeLessThan(10);
    expect(entered).toBeLessThan(10);
  });
});
