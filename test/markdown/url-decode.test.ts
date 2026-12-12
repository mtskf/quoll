import { describe, expect, it } from "vitest";
import { gfmParser } from "../../src/markdown/gfm-parser.js";
import { isAllowedUrl } from "../../src/markdown/url-allowlist.js";
import {
  decodeMarkdownDestination,
  encodeMarkdownDestination,
} from "../../src/markdown/url-decode.js";

/** The destination the SHIPPED parser extracts from `[t](dest)`, decoded the way
 *  every Quoll consumer decodes it. A regex cannot stand in for the parser here:
 *  it truncates at the first `)` of a parenthesised URL. Null when no link forms;
 *  an empty destination has no URL node and reads as "". */
function parsedDestination(dest: string): string | null {
  const md = `[t](${dest})`;
  let url = "";
  let seenUrl = false;
  let linkSpansAll = false;
  gfmParser.parse(md).iterate({
    enter: (n) => {
      if (n.name === "Link" && n.from === 0 && n.to === md.length) {
        linkSpansAll = true;
      }
      if (n.name === "URL" && !seenUrl) {
        seenUrl = true;
        url = md.slice(n.from, n.to);
      }
    },
  });
  return linkSpansAll ? decodeMarkdownDestination(url) : null;
}

// Deterministic PRNG (mulberry32) — a failing sample must reproduce on re-run.
function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("decodeMarkdownDestination", () => {
  it("strips surrounding angle brackets", () => {
    expect(decodeMarkdownDestination("<https://example.com>")).toBe("https://example.com");
  });

  it("undoes backslash escapes", () => {
    expect(decodeMarkdownDestination("javascript\\:alert(1)")).toBe("javascript:alert(1)");
  });

  it("decodes numeric character references", () => {
    expect(decodeMarkdownDestination("javascript&#58;alert(1)")).toBe("javascript:alert(1)");
  });

  it("decodes hex character references", () => {
    expect(decodeMarkdownDestination("javascript&#x3A;alert(1)")).toBe("javascript:alert(1)");
  });

  it("decodes URL-impactful named entities (case-insensitive)", () => {
    expect(decodeMarkdownDestination("javascript&colon;alert(1)")).toBe("javascript:alert(1)");
    expect(decodeMarkdownDestination("javascript&COLON;alert(1)")).toBe("javascript:alert(1)");
  });

  it("returns relative paths unchanged", () => {
    expect(decodeMarkdownDestination("/relative/path")).toBe("/relative/path");
    expect(decodeMarkdownDestination("#frag")).toBe("#frag");
  });

  it("returns http/https URLs unchanged when no escapes are present", () => {
    expect(decodeMarkdownDestination("https://example.com/path?q=1")).toBe(
      "https://example.com/path?q=1"
    );
  });

  // Regression: NAMED_ENTITIES is a plain object literal, so a bare
  // `LOOKUP[name] ?? SUBSTITUTE` resolves `Object.prototype` member names
  // (`constructor` is the one that survives the `.toLowerCase()` fold) to the
  // inherited native function instead of failing closed — the function source
  // carries no `:` scheme, so isAllowedUrl would classify it as a relative
  // path and ALLOW it. The decoder must treat every unknown named entity —
  // prototype member names included — as undecodable and substitute NUL.
  it("decodes Object.prototype member-named entities to the NUL substitute, not inherited functions", () => {
    expect(decodeMarkdownDestination("&constructor;")).toBe("\u0000");
    expect(decodeMarkdownDestination("&CONSTRUCTOR;")).toBe("\u0000");
    expect(decodeMarkdownDestination("&toString;")).toBe("\u0000");
    expect(decodeMarkdownDestination("&valueOf;")).toBe("\u0000");
  });

  it("rejects a URL whose scheme is hidden behind an Object.prototype member-named entity", () => {
    const decoded = decodeMarkdownDestination("javascript&constructor;alert(1)");
    expect(isAllowedUrl(decoded)).toBe(false);
  });
});

describe("encodeMarkdownDestination", () => {
  it("leaves a plain URL untouched", () => {
    expect(encodeMarkdownDestination("https://x.com/a?b=1&c=2#f")).toBe(
      "https://x.com/a?b=1&c=2#f"
    );
  });

  it("escapes `&` only where the decoder would read a character reference", () => {
    expect(encodeMarkdownDestination("?a=1&amp;b=2")).toBe("?a=1&amp;amp;b=2");
    expect(encodeMarkdownDestination("?a=1&copy;")).toBe("?a=1&amp;copy;");
    expect(encodeMarkdownDestination("a&#58;b")).toBe("a&amp;#58;b");
    expect(encodeMarkdownDestination("a&#58x")).toBe("a&amp;#58x");
    expect(encodeMarkdownDestination("a&#X3a;b")).toBe("a&amp;#X3a;b");
    // Not reference-shaped to the decoder: a named run without `;`, a bare `&`.
    expect(encodeMarkdownDestination("?a=1&copy=2&lt=3&&")).toBe("?a=1&copy=2&lt=3&&");
  });

  it("writes every backslash as a character reference", () => {
    expect(encodeMarkdownDestination("a\\_b")).toBe("a&#92;_b");
    expect(encodeMarkdownDestination("a\\b")).toBe("a&#92;b");
  });

  it("keeps a trailing backslash inside the angle form", () => {
    // `&#92;` cannot escape the closing `>` under any parser, with or without
    // escape parity (1.8.1–1.8.2 lack it).
    expect(encodeMarkdownDestination("x(\\")).toBe("<x(&#92;>");
    expect(parsedDestination(encodeMarkdownDestination("x(\\"))).toBe("x(\\");
  });

  it("reads the v0.1.86–0.1.87 spelling `<x(\\\\>` as a destination ending in one backslash", () => {
    // Stock 1.8.1–1.8.2 read the `>` after an even backslash run as escaped and
    // drop the destination; 1.8.3 restores escape parity (Quoll patched it until
    // then, LEARNING "Dependency policy", 2026-11-25). Red on 1.8.1–1.8.2.
    expect(parsedDestination("<x(\\\\>")).toBe("x(\\");
  });

  it("still reads an odd backslash run before `>` as escaping it", () => {
    expect(parsedDestination("<a\\>")).toBeNull();
    expect(parsedDestination("<a\\\\\\>")).toBeNull();
  });

  it("ends an angle destination at its own `>` when later prose has another `>)`", () => {
    // Stock 1.8.1–1.8.2 extend the URL to the later `>)`, so a click opens a
    // different target and the reveal hides ` then >)`.
    const href = "https://example.test/a(b)\\";
    for (const prefix of ["[t]", "![t]"]) {
      const md = `${prefix}(<https://example.test/a(b)\\\\>) then >)`;
      const node = gfmParser.parse(md).topNode.firstChild?.firstChild;
      const url = node?.getChild("URL");
      expect(node?.name).toBe(prefix === "[t]" ? "Link" : "Image");
      expect(md.slice(node?.to)).toBe(" then >)");
      expect(url && decodeMarkdownDestination(md.slice(url.from, url.to))).toBe(href);
    }
  });

  it("writes angle brackets as references and wraps only for whitespace or parens", () => {
    expect(encodeMarkdownDestination("a<b>c")).toBe("a&lt;b&gt;c");
    expect(encodeMarkdownDestination("a b")).toBe("<a b>");
    expect(encodeMarkdownDestination("a(b)c")).toBe("<a(b)c>");
    expect(encodeMarkdownDestination("a b<c>d")).toBe("<a b&lt;c&gt;d>");
    expect(encodeMarkdownDestination("<a>")).toBe("&lt;a&gt;");
  });

  const cases = [
    "?a=1&amp;b=2",
    "&copy;",
    "&#58;",
    "&#58x",
    "&#x3A;&#0;&#xD800;",
    "&amp;amp;",
    "\\&amp;",
    "a\\_b",
    "a\\b",
    "a\\",
    "a\\<b",
    "a<b>",
    "<a>",
    "<a b>",
    "a (b) c",
    "a)b(c",
    "[x](y)",
    "日本語 &lt; ünï\u{1F600}",
    "",
  ];
  it.each(cases)("round-trips %j through the decoder and the shipped parser", (href) => {
    const enc = encodeMarkdownDestination(href);
    expect(decodeMarkdownDestination(enc)).toBe(href);
    expect(parsedDestination(enc)).toBe(href);
  });

  it("round-trips arbitrary hrefs (property)", () => {
    // Fragments chosen to collide: reference heads and tails, backslashes next to
    // punctuation and to the characters the encoder itself rewrites, both bracket
    // kinds, parens, whitespace, non-ASCII. CR/LF are excluded — the one documented
    // gap (no single-line destination form can carry them).
    const atoms = [
      // Whole references: three independent draws in the right order almost never
      // happen, so the shapes the decoder consumes go in as single atoms.
      "&amp;",
      "&lt;",
      "&copy;",
      "&colon;",
      "&#58;",
      "&#58",
      "&#x3A;",
      "&#X3a",
      "&",
      "&",
      "#",
      "#x",
      ";",
      ";",
      "amp",
      "lt",
      "gt",
      "copy",
      "colon",
      "58",
      "3A",
      "x",
      "\\",
      "\\",
      "_",
      ":",
      "/",
      "?",
      "=",
      ".",
      "-",
      "!",
      "*",
      "`",
      '"',
      "'",
      "~",
      "|",
      "<",
      ">",
      "[",
      "]",
      "(",
      ")",
      " ",
      "\t",
      "a",
      "Z",
      "0",
      "é",
      "日",
      "\u{1F600}",
      "\u00a0",
    ];
    const rand = mulberry32(0x5eed);
    let withReference = 0;
    for (let i = 0; i < 20000; i++) {
      const len = Math.floor(rand() * 12);
      let href = "";
      for (let j = 0; j < len; j++) {
        href += atoms[Math.floor(rand() * atoms.length)];
      }
      const enc = encodeMarkdownDestination(href);
      // The encoder writes `&amp;` only when it escapes a reference.
      if (enc.includes("&amp;")) {
        withReference++;
      }
      const decoded = decodeMarkdownDestination(enc);
      const parsed = parsedDestination(enc);
      if (decoded !== href || parsed !== href) {
        // Report the sample, not a bare boolean.
        expect({ href, enc, decoded, parsed }).toEqual({
          href,
          enc,
          decoded: href,
          parsed: href,
        });
      }
    }
    // Pin the distribution, not just the round-trip: without the whole-reference
    // atoms this seed escapes a reference in 48 samples, with them in 10595. An
    // atom or seed change that starves the reference axis must go red here.
    expect(withReference).toBeGreaterThan(5000);
  });
});

describe("destination attack slices", () => {
  it.each([
    ["<javascript:alert(1)>", "javascript:alert(1)"],
    ["javascript\\:alert(1)", "javascript:alert(1)"],
    ["javascript\\&colon;alert(1)", "javascript:alert(1)"],
    ["javascript&#58;alert(1)", "javascript:alert(1)"],
    ["javascript&#58alert(1)", "javascript:alert(1)"],
    ["javascript&#x3A;alert(1)", "javascript:alert(1)"],
    ["javascript&#X3A;alert(1)", "javascript:alert(1)"],
    ["javascript&#x3A:alert(1)", "javascript::alert(1)"],
    ["jav&#x61;script:alert(1)", "javascript:alert(1)"],
    ["javascript&COLON;alert(1)", "javascript:alert(1)"],
    ["foo&plus;bar&colon;x", "foo+bar:x"],
    ["foo&period;bar&colon;x", "foo.bar:x"],
    ["java&tab;script:1", "java\tscript:1"],
    ["java&NewLine;script:1", "java\nscript:1"],
    ["java&newline;script:1", "java\nscript:1"],
    ["javascript&unknownentity;:1", "javascript\u0000:1"],
    ["https://x/&#x110000;", "https://x/\u0000"],
    ["javascript&#xD800;:1", "javascript\u0000:1"],
    ["java&#0;script:1", "java\u0000script:1"],
    ["java\u0000script:1", "java\u0000script:1"],
    ["//evil.test/x", "//evil.test/x"],
  ])("handles %j", (raw, decoded) => {
    expect(decodeMarkdownDestination(raw)).toEqual(decoded);
  });
});
