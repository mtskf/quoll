// @vitest-environment happy-dom
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { EditorSelection, EditorState } from "@codemirror/state";
import { type DecorationSet, EditorView } from "@codemirror/view";
import { type SyntaxNode, TreeBuffer } from "@lezer/common";
import { describe, expect, it } from "vitest";
import { blockquoteReveal } from "../../../src/webview/cm/decorations/blockquote-reveal.js";
import { syntaxRevealProviders } from "../../../src/webview/cm/decorations/index.js";
import { QuotePaddingWidget } from "../../../src/webview/cm/decorations/quote-padding-widget.js";
import type {
  BuildContext,
  DecorationProvider,
} from "../../../src/webview/cm/decorations/types.js";
import { fullTree } from "../helpers/full-tree.js";

function ctx(
  doc: string,
  selection: EditorSelection,
  visibleRange?: { from: number; to: number }
): BuildContext {
  const state = EditorState.create({
    doc,
    selection,
    extensions: [markdown({ base: markdownLanguage })],
  });
  return {
    state,
    selection,
    visibleRanges: [visibleRange ?? { from: 0, to: state.doc.length }],
    tree: fullTree(state),
  };
}

function tagsOf(set: DecorationSet): Array<{ from: number; to: number; kind: "mark" | "replace" }> {
  const out: Array<{ from: number; to: number; kind: "mark" | "replace" }> = [];
  const iter = set.iter();
  while (iter.value !== null) {
    const cls = (iter.value.spec as { class?: string }).class;
    out.push({ from: iter.from, to: iter.to, kind: cls === undefined ? "replace" : "mark" });
    iter.next();
  }
  return out;
}

describe("blockquote reveal provider", () => {
  it("HIDE: replace range covers `> ` (mark + trailing space) when caret is outside", () => {
    const doc = "> quoted\nparagraph";
    const set = blockquoteReveal.build(ctx(doc, EditorSelection.single(15))); // in "paragraph"
    const ranges = tagsOf(set);
    expect(ranges.length).toBe(1);
    expect(ranges[0]?.kind).toBe("replace");
    expect(ranges[0]?.from).toBe(0);
    expect(ranges[0]?.to).toBe(2); // `>` + trailing space
  });

  it("HIDE: absorbs a TAB between `>` and content (`>\\tquote`)", () => {
    // Previously the helper consumed only a SINGLE space; `>\tquote` left
    // a phantom tab in the rendered output. The fix consumes all
    // consecutive spaces/tabs between the mark and the content.
    const doc = ">\tquote\nparagraph";
    const caret = doc.indexOf("paragraph") + 3;
    const set = blockquoteReveal.build(ctx(doc, EditorSelection.single(caret)));
    const ranges = tagsOf(set);
    expect(ranges.length).toBe(1);
    expect(ranges[0]?.kind).toBe("replace");
    expect(ranges[0]?.from).toBe(0);
    expect(ranges[0]?.to).toBe(2); // `>` + 1 tab
  });

  it("HIDE: absorbs MULTIPLE structural spaces (`>  quote`)", () => {
    const doc = ">  quote\nparagraph";
    const caret = doc.indexOf("paragraph") + 3;
    const set = blockquoteReveal.build(ctx(doc, EditorSelection.single(caret)));
    const ranges = tagsOf(set);
    expect(ranges.length).toBe(1);
    expect(ranges[0]?.kind).toBe("replace");
    expect(ranges[0]?.from).toBe(0);
    expect(ranges[0]?.to).toBe(3); // `>` + 2 spaces
  });

  // Code inside a quote: the innermost quote mark on a code row hides only
  // its delimiter, so the code renders as it does with the quote removed.
  // Asserted on the rendered text (doc minus every HIDE range, plus the spaces
  // a QuotePaddingWidget draws in its place), line by line.
  function renderedLines(
    doc: string,
    caret = doc.length, // default: on the trailing paragraph line
    providers: readonly DecorationProvider[] = [blockquoteReveal]
  ): string[] {
    const c = ctx(doc, EditorSelection.single(caret));
    const hides: Array<{ from: number; to: number; text: string }> = [];
    for (const p of providers) {
      for (const iter = p.build(c).iter(); iter.value !== null; iter.next()) {
        const spec = iter.value.spec as { class?: string; widget?: unknown };
        if (spec.class !== undefined) {
          continue;
        }
        const text = spec.widget instanceof QuotePaddingWidget ? " ".repeat(spec.widget.cols) : "";
        hides.push({ from: iter.from, to: iter.to, text });
      }
    }
    hides.sort((x, y) => x.from - y.from);
    let shown = "";
    let pos = 0;
    for (const r of hides) {
      shown += doc.slice(pos, Math.max(pos, r.from)) + r.text;
      pos = Math.max(pos, r.to);
    }
    shown += doc.slice(pos);
    return shown.split("\n");
  }

  function renderedLine(doc: string, lineText: string): string {
    const line = renderedLines(doc).find((l) => l.includes(lineText));
    if (line === undefined) {
      throw new Error(`no rendered line contains ${lineText}`);
    }
    return line;
  }

  /** The same document with the OUTERMOST quote (`>` + one space) removed. */
  function unquoted(doc: string): string {
    return doc
      .split("\n")
      .map((l) => l.replace(/^> ?/, ""))
      .join("\n");
  }

  it("HIDE in a quoted FENCED code block keeps the code's indentation", () => {
    const doc = "> ```py\n> def f():\n>     return 1\n> ```\n\nparagraph";
    expect(renderedLine(doc, "def f():")).toBe("def f():");
    expect(renderedLine(doc, "return 1")).toBe("    return 1");
    expect(renderedLine(doc, "```py")).toBe("```py");
  });

  it("HIDE in a quoted INDENTED code block keeps the code's indentation", () => {
    // `>` + 1 delimiter space + 4 code-block spaces (+ 4 more on line 2).
    const doc = ">     def f():\n>         return 1\n\nparagraph";
    expect(renderedLine(doc, "def f():")).toBe("    def f():");
    expect(renderedLine(doc, "return 1")).toBe("        return 1");
  });

  it("HIDE in NESTED quoted code absorbs the gap between quote marks, not the code's indentation", () => {
    // The indent before the inner `>` is insignificant quote syntax: changing
    // it must not move the code, so `> >` and `>   >` render the same body.
    const doc = "> > ```\n> > def f():\n>   >     return 1\n> > ```\n\nparagraph";
    expect(renderedLine(doc, "def f():")).toBe("def f():");
    expect(renderedLine(doc, "return 1")).toBe("    return 1");
  });

  it("HIDE keeps a list's padding between nested quotes on code rows (fenced and indented)", () => {
    const fenced = "> - item\n>   > ```\n>   >   code\n>   > ```\n\nparagraph";
    expect(renderedLine(fenced, "code")).toBe("    code");
    expect(renderedLines(fenced)).toEqual(renderedLines(unquoted(fenced)));
    const indented = "> - item\n>\n>   >     code\n\nparagraph";
    expect(renderedLine(indented, "code")).toBe("      code");
    expect(renderedLines(indented)).toEqual(renderedLines(unquoted(indented)));
  });

  it("HIDE keeps only the list's required padding, not optional indent before the inner `>`", () => {
    // Both body rows belong to the same inner quote; the second adds 2
    // optional spaces before `>`. The list needs 2 columns on both rows.
    const doc = "> - item\n>   > ```\n>   >   code1\n>     >   code2\n>   > ```\n\nparagraph";
    expect(renderedLine(doc, "code1")).toBe("    code1");
    expect(renderedLine(doc, "code2")).toBe("    code2");
  });

  it("HIDE measures list padding in columns: a TAB after the marker and mixed-whitespace rows", () => {
    // `1.\t` advances from column 4 to 8 (Lezer's 4-column tab stops), so
    // the item needs 6 continuation columns after `> `. Row 3 writes those 6
    // columns as 2 spaces + a tab (column 4 → 8); both keep them.
    const doc =
      "> 1.\titem\n>       > ```\n>       >   code1\n>   \t>   code2\n>       > ```\n\nparagraph";
    expect(renderedLine(doc, "code1")).toBe("        code1");
    expect(renderedLine(doc, "code2")).toBe("  \t  code2");
  });

  it("HIDE measures nested list padding from the outer quote, across a tab", () => {
    // `>   \t- inner`: the tab crosses the parent's continuation boundary and
    // Lezer starts the nested ListItem at the dash (column 8). Its content is
    // at column 10, so 8 columns follow `> ` on every continuation row.
    const doc =
      "> 1. item\n>   \t- inner\n>         > ```\n>         >   code\n>         > ```\n\nparagraph";
    expect(renderedLine(doc, "code")).toBe("          code");
  });

  it("HIDE reads an off-screen list opener's row once per tree", () => {
    // The opener row `<run>> - item` is read on the first build only; later
    // builds of the same tree skip it. The parser rejects a continuation `>`
    // 4+ columns past its container base (cm-lezer-quote-padding.test.ts), so
    // the run stays under 4 spaces and the row still opens a list in the quote.
    const reads = (run: number): number[] => {
      const doc = `> intro\n${" ".repeat(run)}> - item\n>   > \`\`\`\n>   >   code\n>   > \`\`\`\n\nparagraph`;
      const body = doc.indexOf(">   >   code");
      const c = ctx(doc, EditorSelection.single(doc.length), { from: body, to: body + 12 });
      const item = c.tree.resolve(doc.indexOf("- item"), 1);
      expect([item.name, item.parent?.name, item.parent?.parent?.name]).toEqual([
        "ListMark",
        "ListItem",
        "BulletList",
      ]);
      expect(item.parent?.parent?.parent?.name).toBe("Blockquote");
      let read = 0;
      const slice = c.state.doc.sliceString.bind(c.state.doc);
      c.state.doc.sliceString = (from: number, to?: number, sep?: string) => {
        const out = slice(from, to, sep);
        read += out.length;
        return out;
      };
      const perBuild: number[] = [];
      for (let k = 0; k < 2; k++) {
        read = 0;
        blockquoteReveal.build(c);
        perBuild.push(read);
      }
      return perBuild;
    };
    const [firstShort, againShort] = reads(1);
    const [, againLong] = reads(3);
    expect(firstShort).toBeGreaterThan(againShort ?? 0);
    expect(againLong).toBe(againShort);
  });

  it("HIDE on a deeply nested code row grows linearly with the nesting depth", () => {
    // Count the child entries Lezer's TreeBuffer.findChild inspects during the
    // first caret-off build (fresh tree) of a single body row with N nested
    // quotes; doubling N must roughly double that work, not quadruple it.
    // `findChild` is @internal in @lezer/common, hence the narrow cast; the
    // `> 0` check below fails loudly if an upgrade renames it.
    type FindChild = (
      this: TreeBuffer,
      start: number,
      end: number,
      dir: number,
      pos: number,
      side: number
    ) => number;
    const proto = TreeBuffer.prototype as unknown as { findChild: FindChild };
    const findChild = proto.findChild;
    let inspected = 0;
    proto.findChild = function (start, end, dir, pos, side) {
      for (let i = start; i !== end; i = this.buffer[i + 3] ?? end) {
        inspected += 1;
      }
      return findChild.call(this, start, end, dir, pos, side);
    };
    const work = (depth: number): number => {
      const q = "> ".repeat(depth);
      const doc = `${q}\`\`\`\n${q}code\n${q}\`\`\`\n\nparagraph`;
      const body = doc.indexOf("\n") + 1;
      const c = ctx(doc, EditorSelection.single(doc.length), {
        from: body,
        to: body + q.length + 4,
      });
      inspected = 0;
      const hides = tagsOf(blockquoteReveal.build(c)).filter((t) => t.kind === "replace");
      expect(hides).toHaveLength(depth);
      return inspected;
    };
    try {
      const small = work(32);
      expect(small).toBeGreaterThan(0);
      expect(work(64)).toBeLessThanOrEqual(2.5 * small);
    } finally {
      proto.findChild = findChild;
    }
  });

  it("HIDE on a single-quote code row reads no further than the quote, however deep the indent", () => {
    // Only the code's own indentation grows; the hide still ends after `> `
    // and the row is read no further than for a short indent.
    const measure = (indent: number): { hide: string; read: number } => {
      const doc = `> \`\`\`\n> ${" ".repeat(indent)}code\n> \`\`\`\n\nparagraph`;
      const body = doc.indexOf("\n") + 1;
      const c = ctx(doc, EditorSelection.single(doc.length), { from: body, to: body + 1 });
      let read = 0;
      const slice = c.state.doc.sliceString.bind(c.state.doc);
      c.state.doc.sliceString = (from: number, to?: number, sep?: string) => {
        const out = slice(from, to, sep);
        read += out.length;
        return out;
      };
      const hide = tagsOf(blockquoteReveal.build(c))
        .map((t) => `${t.from - body}-${t.to - body}`)
        .join(",");
      return { hide, read };
    };
    expect(measure(4).hide).toBe("0-2");
    expect(measure(100_000)).toEqual(measure(4));
  });

  it("HIDE reads a bounded slice of an off-screen list opener", () => {
    // Growing the whitespace after the off-screen `- ` must change neither
    // the hide range on the visible row nor how many characters are read.
    const measure = (run: number): { ranges: string; read: number } => {
      const doc = `> -${" ".repeat(run)}x\n>   > \`\`\`\n>   >   code\n>   > \`\`\`\n\nparagraph`;
      const body = doc.indexOf(">   >   code");
      const c = ctx(doc, EditorSelection.single(doc.length), { from: body, to: body + 12 });
      let read = 0;
      const slice = c.state.doc.sliceString.bind(c.state.doc);
      c.state.doc.sliceString = (from: number, to?: number, sep?: string) => {
        const out = slice(from, to, sep);
        read += out.length;
        return out;
      };
      const ranges = tagsOf(blockquoteReveal.build(c))
        .map((t) => `${t.from - body}-${t.to - body}`)
        .join(",");
      return { ranges, read };
    };
    expect(measure(1_000_000)).toEqual(measure(5));
  });

  it("HIDE shows a quote OPENER's TAB as its leftover columns on a code row", () => {
    // The tab gives one column of padding (CommonMark), so its 2 leftover
    // columns and the 5 spaces make indented code: 7 columns before `code`.
    const doc = ">\t     code\n\nparagraph";
    expect(renderedLine(doc, "code")).toBe("       code");
  });

  it("HIDE lines up a tab-padded fence opener with its body and closer", () => {
    const doc = ">\t~~~\n>   body\n>   ~~~\n\nparagraph";
    expect(renderedLines(doc).slice(0, 3)).toEqual(["  ~~~", "  body", "  ~~~"]);
  });

  it("HIDE keeps a tab's leftover plus spaces as the list padding between nested quotes", () => {
    // `>\t  >`: the tab leaves 2 columns after its padding column, the 2
    // spaces make the 4 columns of list padding (content column 6).
    const doc = ">\t- > ~~~\n>\t  > body\n>     > ~~~\n\nparagraph";
    expect(renderedLine(doc, "body")).toBe("    body");
  });

  it("HIDE shows 4 columns before a closing fence after a tab-padded inner quote", () => {
    const doc = ">\t- > ~~~\n>\t  >\t~~~\n\nparagraph";
    // Premise: row 1 is the fence's closing row, inside the FencedCode.
    const tree = ctx(doc, EditorSelection.single(0)).tree;
    const names: string[] = [];
    for (let n: SyntaxNode | null = tree.resolveInner(doc.lastIndexOf("~~~"), 1); n; n = n.parent) {
      names.push(n.name);
    }
    expect(names).toEqual([
      "CodeMark",
      "FencedCode",
      "Blockquote",
      "ListItem",
      "BulletList",
      "Blockquote",
      "Document",
    ]);
    expect(renderedLines(doc)[1]).toBe("    ~~~");
  });

  it("QuotePaddingWidget draws `cols` spaces and is equal only at the same width", () => {
    const view = new EditorView();
    try {
      const dom = new QuotePaddingWidget(2).toDOM(view);
      expect(dom.textContent).toBe("  ");
      expect(dom.className).toBe("quoll-quote-padding");
    } finally {
      view.destroy();
    }
    expect(new QuotePaddingWidget(2).eq(new QuotePaddingWidget(2))).toBe(true);
    expect(new QuotePaddingWidget(2).eq(new QuotePaddingWidget(3))).toBe(false);
  });

  it("HIDE keeps a list's padding after a tab-padded outer quote on a nested code row", () => {
    // The outer quote's content is column 2 (`>` plus the tab's first column),
    // the list item's content column 6, so the body row keeps 4 columns of
    // list padding before the inner quote.
    const doc = ">\t- > ~~~\n>      > body\n>      > ~~~\n\nparagraph";
    expect(renderedLine(doc, "body")).toBe("    body");
    expect(renderedLine("> x\n>\t- > ~~~\n>     > body\n>     > ~~~\n\nparagraph", "body")).toBe(
      "    body"
    );
  });

  it("a quote OPENER's TAB leaving 3 columns opens a paragraph, not code", () => {
    // `>` at column 3: the tab runs to column 8, one column is padding, and
    // 3 columns of indentation are not code (stock lezer read indented code).
    const doc = "   >\tcode\n\nparagraph";
    expect(renderedLine(doc, "code")).toBe("   code");
  });

  it("HIDE takes a TAB delimiter on a quoted fenced-code CONTINUATION line", () => {
    // Continuation lines consume a space OR tab as the delimiter.
    // The tab's first column is padding; its 2 leftover columns stay.
    const doc = "> ```\n>\t    return 1\n> ```\n\nparagraph";
    expect(renderedLine(doc, "return 1")).toBe("      return 1");
  });

  it("HIDE keeps an indented fence's opener, body and closer aligned", () => {
    // Both fence rows and the body keep the 2-space fence indent, as the
    // same fence renders unquoted, so the revealed fences line up.
    const doc = ">   ```\n>   code\n>   ```\n\nparagraph";
    expect(renderedLines(doc).slice(0, 3)).toEqual(["  ```", "  code", "  ```"]);
  });

  it("HIDE in a quoted LIST's fenced code hides only the quote delimiter", () => {
    // The list padding stays, exactly as an unquoted list's code renders.
    const doc = "> - item\n>   ```\n>   def f():\n>       return 1\n>   ```\n\nparagraph";
    expect(renderedLines(doc).slice(1, 5)).toEqual([
      "  ```",
      "  def f():",
      "      return 1",
      "  ```",
    ]);
    expect(renderedLines(doc)).toEqual(renderedLines(unquoted(doc)));
  });

  it("with the caret in the body, every registered provider reveals the fences at their unquoted columns", () => {
    // Equal and unequal fence indentation, through the full reveal registry:
    // both fences reveal, and each visible fence row (rows 0 and 2) matches
    // the same document with the quote removed.
    for (const doc of [
      ">   ```\n>   code\n>   ```\n\nparagraph",
      ">   ```\n>   code\n> ```\n\nparagraph",
    ]) {
      const bare = unquoted(doc);
      const quotedRows = renderedLines(doc, doc.indexOf("code"), syntaxRevealProviders);
      const bareRows = renderedLines(bare, bare.indexOf("code"), syntaxRevealProviders);
      expect(quotedRows[0]).toContain("```");
      expect(quotedRows[2]).toContain("```");
      expect([quotedRows[0], quotedRows[2]]).toEqual([bareRows[0], bareRows[2]]);
    }
  });

  it("HIDE covers the `> ` before a quoted Setext underline", () => {
    // @lezer/markdown 1.8.1 gave the underline line no QuoteMark, so its `> `
    // stayed visible; 1.8.2+ attaches one (see gfm-parser.test.ts).
    const doc = "> Title\n> more\n> ---\n\nparagraph";
    const caret = doc.indexOf("paragraph") + 3;
    const ranges = tagsOf(blockquoteReveal.build(ctx(doc, EditorSelection.single(caret))));
    expect(ranges).toEqual([
      { from: 0, to: 2, kind: "replace" },
      { from: 8, to: 10, kind: "replace" },
      { from: 15, to: 17, kind: "replace" },
    ]);
  });

  it("REVEAL: mark range covers only `>` (NOT trailing space) when caret on the line", () => {
    const doc = "> quoted\nparagraph";
    const set = blockquoteReveal.build(ctx(doc, EditorSelection.single(4))); // in "quoted"
    const ranges = tagsOf(set);
    expect(ranges.length).toBe(1);
    expect(ranges[0]?.kind).toBe("mark");
    expect(ranges[0]?.from).toBe(0);
    expect(ranges[0]?.to).toBe(1);
  });

  it("nested `> >`: each level emits its own decoration, both line-keyed", () => {
    // Append a non-blockquote paragraph + put the caret INSIDE it so the
    // blockquote line has no selection. The earlier single-line
    // `"> > nested"` with `selection(doc.length)` sat the caret on the only
    // line and produced two REVEAL marks, not the asserted two HIDE marks.
    const doc = "> > nested\n\nparagraph";
    const caret = doc.indexOf("paragraph") + 3;
    const set = blockquoteReveal.build(ctx(doc, EditorSelection.single(caret)));
    const ranges = tagsOf(set);
    expect(ranges.length).toBe(2);
    expect(ranges.every((r) => r.kind === "replace")).toBe(true);
  });

  it("nested `> >` with caret in content → BOTH marks reveal (caret is on the same line)", () => {
    const doc = "> > nested";
    const set = blockquoteReveal.build(ctx(doc, EditorSelection.single(8))); // in "nested"
    const ranges = tagsOf(set);
    expect(ranges.length).toBe(2);
    expect(ranges.every((r) => r.kind === "mark")).toBe(true);
  });

  it("PER-LINE REVEAL TRIGGER: multi-line blockquote → caret on line 2 reveals ONLY line 2's mark", () => {
    // "> line 1\n> line 2\n> line 3"
    const doc = "> line 1\n> line 2\n> line 3";
    // Caret on line 2's "line".
    const sel = EditorSelection.single("> line 1\n> li".length);
    const set = blockquoteReveal.build(ctx(doc, sel));
    const ranges = tagsOf(set);
    expect(ranges.length).toBe(3);
    // Line 1 mark: hide. Line 2 mark: reveal. Line 3 mark: hide.
    expect(ranges[0]?.kind).toBe("replace");
    expect(ranges[1]?.kind).toBe("mark");
    expect(ranges[2]?.kind).toBe("replace");
  });

  it("respects visibleRanges: mark on line 3 is NOT emitted when viewport ends at line 2", () => {
    const doc = "> line 1\n> line 2\n> line 3";
    // Viewport covers lines 1+2 only (offset 0 .. end-of-line-2).
    const vrTo = "> line 1\n> line 2".length;
    const set = blockquoteReveal.build(ctx(doc, EditorSelection.single(0), { from: 0, to: vrTo }));
    const ranges = tagsOf(set);
    expect(ranges.length).toBe(2); // only line 1 + line 2
  });

  it("emits nothing for non-blockquote content", () => {
    const doc = "just a paragraph\n# heading";
    const set = blockquoteReveal.build(ctx(doc, EditorSelection.single(0)));
    expect(set.size).toBe(0);
  });

  it("identity round-trip: ctx.state.doc is never mutated", () => {
    const doc = "> q\nparagraph";
    const c = ctx(doc, EditorSelection.single(0));
    const before = c.state.doc.toString();
    blockquoteReveal.build(c);
    expect(c.state.doc.toString()).toBe(before);
  });
});
