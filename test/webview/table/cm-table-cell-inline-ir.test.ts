// @vitest-environment happy-dom
// `parseCellInline` losslessness: the IR's spans must PARTITION the source —
// ordered, contiguous, gap-free, covering — so that slicing the source by them
// and concatenating gives the input back character for character. Everything
// downstream (dimming, the source map, drag mapping) reads offsets off this IR,
// so a construct whose arm forgets a span silently shifts every offset after it.
// Two levels are pinned: the outer partition over the whole cell, and each
// leaf's own boundary spans partitioning ITS outer span (a link's brackets,
// label, parens and destination) — the level at which dimming picks characters,
// and invisible to the outer check.
// The DOM is never touched here, and the global environment is node
// (vitest.config.ts), so the pragma is not load-bearing today. It stays because
// the module under test is one import away from the renderer that IS — the
// first assertion that renders needs no pragma edit to work.
import { describe, expect, it, vi } from "vitest";

import type { Resolved, Span } from "../../../src/webview/cm/inline/inline-emphasis.js";
import type { CellLeaf } from "../../../src/webview/cm/inline/inline-ir.js";
import { commonMarkAltText, parseCellInline } from "../../../src/webview/cm/inline/inline-ir.js";

// ── parseCellInline losslessness ─────────────────────────────────────────────

// Depth-first ordered leaf spans: text spans, leaf outer spans, and for
// emphasis the openDelim span, then children (recursive), then closeDelim.
function leafSpans(ir: Resolved<CellLeaf>[]): Array<{ from: number; to: number }> {
  const out: Array<{ from: number; to: number }> = [];
  for (const n of ir) {
    if (n.kind === "emphasis") {
      out.push(n.openDelim, ...leafSpans(n.children), n.closeDelim);
    } else {
      out.push(n.span);
    }
  }
  return out;
}

describe("parseCellInline losslessness", () => {
  const corpus = [
    "hello",
    "",
    "*em*",
    "**b**",
    "***t***",
    "a_b_c",
    "*a**b*",
    "**a*a*a*",
    "x \\| y",
    "`code`",
    "see [docs](https://example.com)",
    "![alt](https://x.test/i.png)",
    "<https://x.test>",
    "[bad](javascript:1)",
    "a*b©*c",
    "pre **a *b* c** post",
    "~~x~~",
    "==x==",
    "~~*x*~~",
    "a ~~b~~ ==c== d",
    "``x``",
    "`` `a` ``",
    "\\```x``",
    "``a",
  ];
  for (const raw of corpus) {
    it(`partitions ${JSON.stringify(raw)} into ordered leaves that reconstruct the source`, () => {
      const spans = leafSpans(parseCellInline(raw));
      // ordered + contiguous + covering
      let cursor = 0;
      let rebuilt = "";
      for (const s of spans) {
        expect(s.from).toBe(cursor);
        rebuilt += raw.slice(s.from, s.to);
        cursor = s.to;
      }
      expect(cursor).toBe(raw.length);
      expect(rebuilt).toBe(raw);
    });
  }

  it("exposes link boundary spans for dimming", () => {
    const ir = parseCellInline("[docs](https://x.test)");
    const link = ir[0];
    if (link.kind !== "leaf" || link.leaf.kind !== "link") {
      throw new Error("expected link leaf");
    }
    expect(link.leaf.safeUrl).toBe("https://x.test");
    expect("[docs](https://x.test)".slice(link.leaf.label.from, link.leaf.label.to)).toBe("docs");
    expect("[docs](https://x.test)".slice(link.leaf.dest.from, link.leaf.dest.to)).toBe(
      "https://x.test"
    );
  });

  // Per-construct boundary spans must partition each leaf's OUTER span in source
  // order — else PR2 dims the wrong characters while the outer-span partition
  // test above still passes (Codex plan review Conf 98).
  it("each leaf's boundary spans partition its outer span in order", () => {
    const samples: Array<{ raw: string; kind: CellLeaf["kind"] }> = [
      { raw: "a\\|b", kind: "escape" },
      { raw: "`code`", kind: "code" },
      { raw: "`` `a` ``", kind: "code" },
      { raw: "see [docs](https://example.com)", kind: "link" },
      { raw: "![alt](https://x.test/i.png)", kind: "image" },
      { raw: "<https://x.test>", kind: "autolink" },
    ];
    for (const { raw, kind } of samples) {
      const leaves = walkLeaves(parseCellInline(raw));
      // Pin that the construct is emitted as the EXPECTED leaf kind (not folded
      // into text) — else the boundary check below is vacuous when the leaf is
      // absent (Codex re-review Conf 97).
      const matching = leaves.filter((n) => n.leaf.kind === kind);
      expect(matching).toHaveLength(1);
      let cursor = matching[0].span.from;
      for (const p of leafBoundarySpans(matching[0].leaf)) {
        expect(p.to).toBeGreaterThanOrEqual(p.from); // reject reversed/overlapping spans (Conf 95)
        expect(p.from).toBe(cursor);
        cursor = p.to;
      }
      expect(cursor).toBe(matching[0].span.to);
    }
  });

  // The stripped space of `` `` `a` `` `` is fence, not content, so every
  // consumer (render, alt text, source map) sees the CommonMark content.
  it("folds the stripped padding space of a code span into its fences", () => {
    const raw = "`` `a` ``";
    const [code] = walkLeaves(parseCellInline(raw));
    if (code.leaf.kind !== "code") {
      throw new Error("expected code leaf");
    }
    expect(raw.slice(code.leaf.openFence.from, code.leaf.openFence.to)).toBe("`` ");
    expect(raw.slice(code.leaf.content.from, code.leaf.content.to)).toBe("`a`");
    expect(raw.slice(code.leaf.closeFence.from, code.leaf.closeFence.to)).toBe(" ``");
  });

  // An unclosed backtick run must not rescan the rest of the cell per opener:
  // `\``x` repeated was quadratic after #606. Wall-clock ratios are too noisy
  // for CI (GC dominates at testable sizes), so this counts the characters the
  // backtick searches examine and bounds them by the cell length.
  it("tokenizes repeated unclosed backtick runs in linear search work", () => {
    const raw = "\\``x".repeat(3200);
    let work = 0;
    const indexOf = String.prototype.indexOf;
    const spy = vi.spyOn(String.prototype, "indexOf").mockImplementation(function (
      this: string,
      search: string,
      from?: number
    ): number {
      const found = indexOf.call(this, search, from);
      if (search === "`") {
        // Characters this search examined, up to its match or the end.
        work += (found === -1 ? this.length : found + 1) - Math.max(0, from ?? 0);
      }
      return found;
    });
    try {
      parseCellInline(raw);
    } finally {
      spy.mockRestore();
    }
    expect(work).toBeLessThanOrEqual(2 * raw.length);
  });

  // Many successive spans of one width: each opener must close on the FIRST
  // later run of its width, never a run it already consumed or a later one.
  it("closes each of many same-width spans on its own next run", () => {
    const raw = "``a`` ".repeat(200);
    const codes = walkLeaves(parseCellInline(raw)).filter((n) => n.leaf.kind === "code");
    expect(codes.map((n) => [n.span.from, n.span.to])).toEqual(
      Array.from({ length: 200 }, (_, k) => [6 * k, 6 * k + 5])
    );
  });

  it("pins text values and emphasis delimiter span/length/char invariants", () => {
    const raw = "pre **a *b* c** post";
    for (const n of walkAll(parseCellInline(raw))) {
      if (n.kind === "text") {
        expect(raw.slice(n.span.from, n.span.to)).toBe(n.value);
      } else if (n.kind === "emphasis") {
        expect(n.span).toEqual({ from: n.openDelim.from, to: n.closeDelim.to });
        const want = n.tag === "strong" ? 2 : 1;
        expect(n.openDelim.to - n.openDelim.from).toBe(want);
        expect(n.closeDelim.to - n.closeDelim.from).toBe(want);
        const oc = raw.slice(n.openDelim.from, n.openDelim.to);
        const cc = raw.slice(n.closeDelim.from, n.closeDelim.to);
        expect(new Set(oc).size).toBe(1); // a run of one delimiter char
        expect(oc[0]).toBe(cc[0]);
      }
    }
  });
});

// Link/image brackets: a `]` belongs to the nearest open `[` (CommonMark §6.3),
// so labels nest, while code spans, escapes and autolinks hide their brackets.
// Nested labels re-enter the parser through the walker's depth budget.
describe("link/image brackets", () => {
  it.each([
    ["![`x]y`](https://e.test/p.png)", "x]y"],
    ["[![a](u)](v)", "a"],
    ["[a [b] c](u)", "a [b] c"],
    ["[stray `]` [good](u)", "[stray ] good"],
    ["[<https://e.test/a]b>](u)", "https://e.test/a]b"],
  ])("flattens %s to %s", (raw, text) => {
    expect(commonMarkAltText(raw)).toBe(text);
  });

  // CommonMark example 520: the innermost `]` closes the innermost `![`, and an
  // image does not deactivate its outer openers.
  it("flattens nested images to the CommonMark alt (example 520)", () => {
    expect(commonMarkAltText("![[[foo](uri1)](uri2)](uri3)")).toBe("[foo](uri2)");
  });

  // Nested labels re-enter the parser under the walker's shared depth budget
  // (MAX_INLINE_NESTING_DEPTH = 100, starting at 0). The top-level image's alt
  // is flattened at depths 0…99, and the alt reached at depth 100 is returned as
  // literal source: so 101 nested images flatten fully, 102 leave one image.
  const nest = (n: number): string => `${"![".repeat(n)}a${"](u)".repeat(n)}`;
  it.each([
    [101, "a"],
    [102, "![a](u)"],
  ])("caps nested image alts at the depth budget (%i deep)", (n, text) => {
    expect(commonMarkAltText(nest(n))).toBe(text);
  });

  // Emphasis spends from the same budget, so one wrapper moves the cap down by
  // one level; a label re-entry that reset the budget would flatten both fully.
  it.each([
    [100, "a"],
    [101, "![a](u)"],
  ])("shares the depth budget between emphasis and labels (%i deep)", (n, text) => {
    expect(commonMarkAltText(`*${nest(n)}*`)).toBe(text);
  });

  // The autolink shape is the one accepted on main: a scheme of a letter plus
  // `[a-z0-9+.-]*`, `:`, then a non-empty body without whitespace, `<` or `>`.
  it.each([
    ["<a:>", ["text"]],
    ["<a:b<c>", ["text"]],
    ["<A:b>", ["autolink"]],
    ["<a:b c>", ["text"]],
    ["<a:b>>", ["autolink", "text"]],
  ])("tokenizes %s as %j", (raw, kinds) => {
    expect(parseCellInline(raw).map((n) => (n.kind === "leaf" ? n.leaf.kind : n.kind))).toEqual(
      kinds
    );
  });

  // 5000-deep nesting: the shared budget stops re-entry at
  // MAX_INLINE_NESTING_DEPTH, so the result is the inert source of the deepest
  // flattened level — not the whole-input fail-closed fallback a stack overflow
  // would produce.
  it("bounds nested label re-entry by the depth budget", () => {
    const raw = `${"![".repeat(5000)}a${"](u)".repeat(5000)}`;
    const text = commonMarkAltText(raw);
    expect(text).not.toBe(raw);
    expect(text.startsWith("![")).toBe(true);
    expect(text.length).toBeLessThan(raw.length);
  });

  // Unterminated raw HTML openers: each must not search the rest of the cell
  // for its closer again.
  it("searches for raw HTML closers in linear work", () => {
    const raw = "<!--[".repeat(3200);
    let work = 0;
    const indexOf = String.prototype.indexOf;
    const spy = vi.spyOn(String.prototype, "indexOf").mockImplementation(function (
      this: string,
      search: string,
      from?: number
    ): number {
      const found = indexOf.call(this, search, from);
      if (search === "-->") {
        work += (found === -1 ? this.length : found + 1) - Math.max(0, from ?? 0);
      }
      return found;
    });
    try {
      parseCellInline(raw);
    } finally {
      spy.mockRestore();
    }
    expect(work).toBeLessThanOrEqual(2 * raw.length);
  });

  // A failed tag must not backtrack combinatorially: with Unicode whitespace in
  // both the separator and the value class, 30 such attributes took minutes.
  it("rejects a long failed HTML tag without exponential backtracking", () => {
    const raw = `<a${" b=c\u00a0d".repeat(30)}<`;
    const start = performance.now();
    parseCellInline(raw);
    expect(performance.now() - start).toBeLessThan(1000);
  });

  // Every `[` opener scans for its label's `]`; a failed scan must not be
  // repeated by each later opener (`[\]x` repeated was quadratic). Counted as
  // the escape-eligibility tests run on `]`, one per escape per scan.
  it("scans failed labels in linear work across many openers", () => {
    const raw = "[\\]x".repeat(3200);
    let work = 0;
    const test = RegExp.prototype.test;
    const spy = vi.spyOn(RegExp.prototype, "test").mockImplementation(function (
      this: RegExp,
      s: string
    ): boolean {
      if (s === "]") {
        work++;
      }
      return test.call(this, s);
    });
    try {
      parseCellInline(raw);
    } finally {
      spy.mockRestore();
    }
    expect(work).toBeLessThanOrEqual(2 * 3200);
  });

  // Many openers whose destinations run into one unterminated tail — through a
  // shared `]`, or each through its own `](` — must not each re-walk that tail.
  // Counted as the escape-eligibility tests on `a`, one per `\a` per
  // destination walk (plus one per `\a` from tokenize).
  it.each([
    ["one shared `]`", "[\\]x", "]("],
    ["distinct `](` after escaped `]`", "[\\]x](", ""],
    ["distinct `](`", "[a](", ""],
  ])("walks a failed destination tail once across many openers (%s)", (_, unit, join) => {
    const n = 3200;
    const raw = `${unit.repeat(n)}${join}${"\\a".repeat(n)}`;
    let work = 0;
    const test = RegExp.prototype.test;
    const spy = vi.spyOn(RegExp.prototype, "test").mockImplementation(function (
      this: RegExp,
      s: string
    ): boolean {
      if (s === "a") {
        work++;
      }
      return test.call(this, s);
    });
    try {
      parseCellInline(raw);
    } finally {
      spy.mockRestore();
    }
    expect(work).toBeLessThanOrEqual(3 * n);
  });

  // A label of many `<` with no `>`: each autolink candidate must stop at its
  // first disqualifying character, not search the rest of the cell for `>`.
  it("rejects many autolink candidates in a label without suffix searches", () => {
    const raw = `[${"<".repeat(6400)}](u)`;
    let work = 0;
    const indexOf = String.prototype.indexOf;
    const spy = vi.spyOn(String.prototype, "indexOf").mockImplementation(function (
      this: string,
      search: string,
      from?: number
    ): number {
      const found = indexOf.call(this, search, from);
      if (search === ">") {
        work += (found === -1 ? this.length : found + 1) - Math.max(0, from ?? 0);
      }
      return found;
    });
    try {
      expect(walkLeaves(parseCellInline(raw)).map(({ leaf }) => leaf.kind)).toEqual(["link"]);
    } finally {
      spy.mockRestore();
    }
    expect(work).toBeLessThanOrEqual(2 * raw.length);
  });

  // The same bound outside any link: `tokenize` itself tries each `<`.
  it("rejects a bare run of autolink candidates without suffix searches", () => {
    const raw = "<".repeat(6400);
    let work = 0;
    const indexOf = String.prototype.indexOf;
    const spy = vi.spyOn(String.prototype, "indexOf").mockImplementation(function (
      this: string,
      search: string,
      from?: number
    ): number {
      const found = indexOf.call(this, search, from);
      if (search === ">") {
        work += (found === -1 ? this.length : found + 1) - Math.max(0, from ?? 0);
      }
      return found;
    });
    try {
      expect(parseCellInline(raw).map((n) => n.kind)).toEqual(["text"]);
    } finally {
      spy.mockRestore();
    }
    expect(work).toBeLessThanOrEqual(2 * raw.length);
  });
});

// Structure helpers for the boundary/invariant tests.
type LeafNode = Extract<Resolved<CellLeaf>, { kind: "leaf" }>;
function walkLeaves(ir: Resolved<CellLeaf>[]): LeafNode[] {
  const out: LeafNode[] = [];
  for (const n of ir) {
    if (n.kind === "leaf") {
      out.push(n);
    } else if (n.kind === "emphasis") {
      out.push(...walkLeaves(n.children));
    }
  }
  return out;
}
function walkAll(ir: Resolved<CellLeaf>[]): Resolved<CellLeaf>[] {
  const out: Resolved<CellLeaf>[] = [];
  for (const n of ir) {
    out.push(n);
    if (n.kind === "emphasis") {
      out.push(...walkAll(n.children));
    }
  }
  return out;
}
function leafBoundarySpans(leaf: CellLeaf): Span[] {
  switch (leaf.kind) {
    case "escape":
      return [leaf.marker, leaf.char];
    case "code":
      return [leaf.openFence, leaf.content, leaf.closeFence];
    case "link":
      return [
        leaf.openBracket,
        leaf.label,
        leaf.closeBracket,
        leaf.openParen,
        leaf.dest,
        leaf.closeParen,
      ];
    case "image":
      return [
        leaf.bang,
        leaf.openBracket,
        leaf.alt,
        leaf.closeBracket,
        leaf.openParen,
        leaf.dest,
        leaf.closeParen,
      ];
    case "autolink":
      return [leaf.openAngle, leaf.content, leaf.closeAngle];
  }
}
