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
import { parseCellInline } from "../../../src/webview/cm/inline/inline-ir.js";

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

  // CommonMark §6.5: a URI autolink body may be empty, and its scheme is 2–32
  // characters (one more is text, not an autolink).
  it.each([
    ["<ab:>", "autolink"],
    [`<s${"x".repeat(31)}:a>`, "autolink"],
    [`<s${"x".repeat(32)}:a>`, "text"],
  ])("tokenizes %s as %s", (raw, kind) => {
    expect(parseCellInline(raw).map((n) => (n.kind === "leaf" ? n.leaf.kind : n.kind))).toEqual([
      kind,
    ]);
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

// `commonMarkAltText` re-enters the parser on each link/image label slice
// without a depth budget of its own. That is sound only while a label slice can
// never itself parse to a link/image (re-entry depth <= 1): the label scan stops
// at the first `]` outside a code span, escape or autolink, and re-parsing the
// slice sees the same atoms, so it has no closing `]` left. A label scan
// that balanced nested brackets would break this and must thread a budget.
describe("link/image label re-entry depth", () => {
  const inputs = [
    "![`x]y`](https://e.test/p.png)",
    "[[a](u)](v)",
    "![![a](u)](v)",
    "![[`]`](u)](v)",
    "[`a]` [b](u) `c]`](v)",
    "![a\\][b](u)](v)",
    "[x `` ] ` ] `` [y](u)](v)",
    `${"![".repeat(50)}a${"](u)".repeat(50)}`,
    `${"[`]`".repeat(50)}${"](u)".repeat(50)}`,
    "![<a:`>[x](u)`](v)",
    "![<https://e.test/`>[x](u)`](https://e.test/p.png)",
    "[<a:``>[<a:`>[x](u)`](u)``](v)",
    "![<ab:``>[<a`b@e.co>[x](u)`](u)``](v)",
  ];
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

  it.each(inputs)("a label slice of %s parses to no link/image", (raw) => {
    const labels = walkLeaves(parseCellInline(raw)).flatMap(({ leaf }) =>
      leaf.kind === "link" ? [leaf.label] : leaf.kind === "image" ? [leaf.alt] : []
    );
    expect(labels.length).toBeGreaterThan(0);
    for (const label of labels) {
      const nested = walkLeaves(parseCellInline(raw.slice(label.from, label.to)));
      expect(nested.filter(({ leaf }) => leaf.kind === "link" || leaf.kind === "image")).toEqual(
        []
      );
    }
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
