// The shared heading corpus: one heading per row, and what each consumer reads
// from it. The three columns differ ON PURPOSE:
//
//   - `display`: the outline row. The heading's SOURCE text without its heading
//     syntax: inline markup and internal whitespace stay as typed. A multi-line
//     Setext heading is joined onto one line.
//   - `slug`: the fragment that reaches the heading. Markup removed, GitHub style.
//   - `lintInput`: the string `duplicate-heading-text` compares. The display text
//     with whitespace runs collapsed, ATX headings only.
//
// `null` means that the consumer has nothing for this heading: the outline has no
// row, no fragment reaches it, or the rule does not compare it.

export type HeadingCorpusRow = {
  readonly name: string;
  readonly doc: string;
  readonly display: string | null;
  readonly slug: string | null;
  readonly lintInput: string | null;
};

export const HEADING_CORPUS: readonly HeadingCorpusRow[] = [
  // ATX
  { name: "plain", doc: "# Alpha", display: "Alpha", slug: "alpha", lintInput: "Alpha" },
  { name: "closing run", doc: "## Alpha ##", display: "Alpha", slug: "alpha", lintInput: "Alpha" },
  { name: "empty with a closing run", doc: "# #", display: "", slug: null, lintInput: null },
  { name: "indented", doc: "   # Alpha", display: "Alpha", slug: "alpha", lintInput: "Alpha" },
  {
    name: "internal whitespace run",
    doc: "# A \t B",
    display: "A \t B",
    slug: "a--b",
    lintInput: "A B",
  },
  { name: "content hash", doc: "# C#", display: "C#", slug: "c", lintInput: "C#" },
  {
    name: "inline markup",
    doc: "# **Bold** [x](u)",
    display: "**Bold** [x](u)",
    slug: "bold-x",
    lintInput: "**Bold** [x](u)",
  },
  { name: "quoted", doc: "> # Alpha", display: "Alpha", slug: "alpha", lintInput: "Alpha" },

  // Whitespace. Each `slug` in this block and the next is the anchor GitHub's own
  // renderer gives. It turns every space into a hyphen and drops all other whitespace.
  { name: "symbol", doc: "# A & B", display: "A & B", slug: "a--b", lintInput: "A & B" },
  {
    name: "symbol as a named entity",
    doc: "# A &amp; B",
    display: "A &amp; B",
    slug: "a--b",
    lintInput: "A &amp; B",
  },
  {
    name: "symbol as a numeric entity",
    doc: "# A &#38; B",
    display: "A &#38; B",
    slug: "a--b",
    lintInput: "A &#38; B",
  },
  { name: "tab", doc: "# A\tB", display: "A\tB", slug: "ab", lintInput: "A B" },
  {
    name: "no-break space",
    doc: "# A\u00a0B",
    display: "A\u00a0B",
    slug: "ab",
    lintInput: "A\u00a0B",
  },
  {
    name: "no-break space as an entity",
    doc: "# A &nbsp; B",
    display: "A &nbsp; B",
    slug: "a--b",
    lintInput: "A &nbsp; B",
  },
  {
    name: "ideographic space",
    doc: "# 設計\u3000メモ",
    display: "設計\u3000メモ",
    slug: "設計メモ",
    lintInput: "設計\u3000メモ",
  },
  {
    name: "line feed as an entity",
    doc: "# A &#10; B",
    display: "A &#10; B",
    slug: "a--b",
    lintInput: "A &#10; B",
  },
  {
    name: "symbol first",
    doc: "# 🚧 Work",
    display: "🚧 Work",
    slug: "-work",
    lintInput: "🚧 Work",
  },
  {
    name: "symbol last",
    doc: "# Work 🚧 #",
    display: "Work 🚧",
    slug: "work-",
    lintInput: "Work 🚧",
  },
  {
    name: "raw HTML first",
    doc: '# <a name="x"></a> Alpha',
    display: '<a name="x"></a> Alpha',
    slug: "-alpha",
    lintInput: '<a name="x"></a> Alpha',
  },
  {
    name: "inline code padded with one space on both sides",
    doc: "# A` b `C",
    display: "A` b `C",
    slug: "abc",
    lintInput: "A` b `C",
  },
  {
    name: "inline code padded on one side",
    doc: "# A ` b` C",
    display: "A ` b` C",
    slug: "a--b-c",
    lintInput: "A ` b` C",
  },
  {
    name: "inline code of spaces only",
    doc: "# A`  `B",
    display: "A`  `B",
    slug: "a--b",
    lintInput: "A` `B",
  },

  // References. Each `slug` below is the anchor GitHub's own renderer gives.
  {
    name: "defined reference",
    doc: "# See [a][ref]\n\n[ref]: https://example.com",
    display: "See [a][ref]",
    slug: "see-a",
    lintInput: "See [a][ref]",
  },
  {
    name: "defined reference, label matched by case and whitespace folding",
    doc: "# See [a][ My \t REF ]\n\n> [my ref]: https://example.com",
    display: "See [a][ My \t REF ]",
    slug: "see-a",
    lintInput: "See [a][ My REF ]",
  },
  // Not a link on GitHub, so its brackets are literal text and the label is read.
  {
    name: "undefined reference",
    doc: "# See [a][nope]\n\n[ref]: https://example.com",
    display: "See [a][nope]",
    slug: "see-anope",
    lintInput: "See [a][nope]",
  },
  // Being literal text, the label is read like the rest of the heading.
  {
    name: "undefined reference, inline markup in the label",
    doc: "# See [a][_b_ Caf&eacute; `&eacute;`]",
    display: "See [a][_b_ Caf&eacute; `&eacute;`]",
    slug: "see-ab-café-eacute",
    lintInput: "See [a][_b_ Caf&eacute; `&eacute;`]",
  },
  {
    name: "defined reference, definition label over two quoted lines",
    doc: "# See [a][my ref]\n\n> [my\n> ref]: https://example.com",
    display: "See [a][my ref]",
    slug: "see-a",
    lintInput: "See [a][my ref]",
  },
  {
    name: "Setext, defined reference label over two quoted lines",
    doc: "> See [a][my\n> ref]\n> ===\n\n[my ref]: https://example.com",
    display: "See [a][my ref]",
    slug: "see-a",
    lintInput: null,
  },
  {
    name: "defined reference, `ß` and `SS` are one label",
    doc: "# See [a][SS]\n\n[ß]: https://example.com",
    display: "See [a][SS]",
    slug: "see-a",
    lintInput: "See [a][SS]",
  },
  {
    name: "undefined reference, dotless `ı` is not `i`",
    doc: "# See [a][ı]\n\n[i]: https://example.com",
    display: "See [a][ı]",
    slug: "see-aı",
    lintInput: "See [a][ı]",
  },
  {
    name: "undefined reference, space at the start of the label",
    doc: "# See [a][ Caf&eacute;]",
    display: "See [a][ Caf&eacute;]",
    slug: "see-a-café",
    lintInput: "See [a][ Caf&eacute;]",
  },
  {
    name: "undefined reference, a no-break space is not a space",
    doc: "# See [a][my ref]\n\n[my\u00a0ref]: https://example.com",
    display: "See [a][my ref]",
    slug: "see-amy-ref",
    lintInput: "See [a][my ref]",
  },
  {
    name: "undefined reference, inline code across the end of the label",
    doc: "# See [a][`&eacute;]`]",
    display: "See [a][`&eacute;]`]",
    slug: "see-aeacute",
    lintInput: "See [a][`&eacute;]`]",
  },
  {
    name: "Setext, undefined reference with inline code over two quoted lines",
    doc: "> See [a][`&eacute;]\n> b`]\n> ===",
    display: "See [a][`&eacute;] b`]",
    slug: "see-aeacute-b",
    lintInput: null,
  },
  // A destination cannot hold a line break, so `<1\n.>` is text.
  {
    name: "Setext, undefined reference beside a destination broken over two lines",
    doc: "> - [a][b] [x](<1\n>   .>)\n>   ===",
    display: "[a][b] [x](<1 .>)",
    slug: "ab-x1",
    lintInput: null,
  },
  // Four spaces in, a `>` line continues the paragraph, and so the code span.
  {
    name: "Setext, undefined reference above an indented `>` line",
    doc: "- [a][b] `x\n      >&eacute;`\n  ===",
    display: "[a][b] `x >&eacute;`",
    slug: "ab-x-eacute",
    lintInput: null,
  },
  // The no-break space keeps `--` from being the underline.
  {
    name: "Setext, undefined reference above a line that is almost an underline",
    doc: "[a][b]&#32;\n--\u00a0\n===",
    display: "[a][b]&#32; --",
    slug: "ab---",
    lintInput: null,
  },
  // `[a][b]` is no link, so `b` is the text of the next one.
  {
    name: "undefined reference before a defined one",
    doc: "# See [a][b][ref] c\n\n[ref]: https://example.com",
    display: "See [a][b][ref] c",
    slug: "see-ab-c",
    lintInput: "See [a][b][ref] c",
  },
  {
    name: "chain of references, the middle one defined",
    doc: "# See [a][b][c][d]\n\n[c]: https://example.com",
    display: "See [a][b][c][d]",
    slug: "see-abd",
    lintInput: "See [a][b][c][d]",
  },
  {
    name: "whitespace-only label is text",
    doc: "# See [a][ ]b",
    display: "See [a][ ]b",
    slug: "see-a-b",
    lintInput: "See [a][ ]b",
  },
  {
    name: "empty label after an undefined one is not a pair",
    doc: "# See [a][][ref] [b][](u)\n\n[ref]: https://example.com",
    display: "See [a][][ref] [b][](u)",
    slug: "see-a-b",
    lintInput: "See [a][][ref] [b][](u)",
  },
  {
    name: "collapsed reference before another one",
    doc: "# See [a][][ref]\n\n[a]: https://example.com\n[ref]: https://example.com",
    display: "See [a][][ref]",
    slug: "see-aref",
    lintInput: "See [a][][ref]",
  },
  {
    name: "collapsed reference",
    doc: "# See [a][]b\n\n[a]: https://example.com",
    display: "See [a][]b",
    slug: "see-ab",
    lintInput: "See [a][]b",
  },
  // The CommonMark spec rejects a destination that leaves a `(` open; GitHub, like
  // Lezer, accepts it.
  {
    name: "defined reference, unclosed parenthesis in the destination",
    doc: "# See [a][ref]\n\n[ref]: broken(",
    display: "See [a][ref]",
    slug: "see-a",
    lintInput: "See [a][ref]",
  },
  {
    name: "defined reference, balanced and escaped parentheses in the destination",
    doc: "# See [a][one] [b][two] [c][three]\n\n[one]: x(y)\n[two]: x\\(\n[three]: <x(>",
    display: "See [a][one] [b][two] [c][three]",
    slug: "see-a-b-c",
    lintInput: "See [a][one] [b][two] [c][three]",
  },
  // The label is the visible text here.
  {
    name: "shortcut reference",
    doc: "# See [ref]\n\n[ref]: https://example.com",
    display: "See [ref]",
    slug: "see-ref",
    lintInput: "See [ref]",
  },

  // Character references
  {
    name: "named entity, punctuation",
    doc: "# AT&amp;T",
    display: "AT&amp;T",
    slug: "att",
    lintInput: "AT&amp;T",
  },
  {
    name: "named entity, letter",
    doc: "# Caf&eacute;",
    display: "Caf&eacute;",
    slug: "café",
    lintInput: "Caf&eacute;",
  },
  {
    name: "unknown entity name is literal",
    doc: "# A&bogus;B",
    display: "A&bogus;B",
    slug: "abogusb",
    lintInput: "A&bogus;B",
  },
  {
    name: "numeric entity",
    doc: "# Caf&#233;",
    display: "Caf&#233;",
    slug: "café",
    lintInput: "Caf&#233;",
  },

  // Setext: never a lint input
  { name: "Setext h1", doc: "Alpha\n===", display: "Alpha", slug: "alpha", lintInput: null },
  { name: "Setext h2", doc: "Alpha\n---", display: "Alpha", slug: "alpha", lintInput: null },
  {
    name: "Setext, indented",
    doc: "   Alpha\n  ===",
    display: "Alpha",
    slug: "alpha",
    lintInput: null,
  },
  {
    name: "Setext, internal whitespace run",
    doc: "A \t B\n===",
    display: "A \t B",
    slug: "a--b",
    lintInput: null,
  },
  {
    name: "Setext, hashes are content",
    doc: "#Alpha #\n===",
    display: "#Alpha #",
    slug: "alpha-",
    lintInput: null,
  },
  {
    name: "Setext, inline markup",
    doc: "**Bold** [x](u)\n===",
    display: "**Bold** [x](u)",
    slug: "bold-x",
    lintInput: null,
  },
  {
    name: "Setext, multi-line",
    doc: "Alpha\n  beta\n===",
    display: "Alpha beta",
    slug: "alphabeta",
    lintInput: null,
  },
  {
    name: "Setext, multi-line in a quoted list item",
    doc: "> - Alpha\n>   beta\n>   ---",
    display: "Alpha beta",
    slug: "alphabeta",
    lintInput: null,
  },
  {
    name: "Setext, a space before a backslash break stays",
    doc: "Alpha \\\nbeta\n===",
    display: "Alpha \\ beta",
    slug: "alpha-beta",
    lintInput: null,
  },
  {
    name: "Setext, a line break in inline code is a space",
    doc: "> A `b  \n>   c` d\n> ===",
    display: "A `b c` d",
    slug: "a-b---c-d",
    lintInput: null,
  },
  // The quote's `>` sits between the `(` and the destination in the tree.
  {
    name: "Setext, quoted link with its destination on the next line",
    doc: "> [Alpha](\n> secret)\n> ===",
    display: "[Alpha]( secret)",
    slug: "alpha",
    lintInput: null,
  },
  // A lone `-` / `=` is shown as a paragraph (a list being typed), so the outline
  // skips it. GitHub renders it as a heading, so its fragment resolves.
  { name: "Setext, lone `-`", doc: "Alpha\n-", display: null, slug: "alpha", lintInput: null },
  { name: "Setext, lone `=`", doc: "Alpha\n=", display: null, slug: "alpha", lintInput: null },
];
