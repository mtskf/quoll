// Raw URLs in pasted text, shared by the table converter (html-table-to-gfm.ts) and
// the prose serializer (inline-runs.ts). Pure and DOM-free.
//
// Pasted text is escaped so that it stays literal, but a backslash inside a raw
// `http(s)://` / `www.` URL is part of the URL, not an escape, and so is one right
// AFTER it (`https://e.test/a\*\*`). So this module decides where a URL starts and ends,
// and writes that range as an explicit link. Only a run of text that every parser reads
// the same way stays bare: nothing here predicts how a parser reads any other bare URL.

import { encodeMarkdownDestination } from "../../../markdown/url-decode.js";
import { MAX_HREF_LENGTH } from "../../../shared/protocol.js";

/** Backslash-escape the Markdown-inline-active characters that can form an
 *  explicit link/image/code/emphasis/strikethrough/highlight, plus `&` (HTML
 *  entity references), so pasted text renders as LITERAL text. `\` is escaped FIRST
 *  so the backslashes added for the rest are not doubled. `&` is included so an
 *  entity-looking cell such as `&copy; 2024` round-trips verbatim instead of
 *  resolving to `© 2024` (a fidelity fix — entities carry no security weight,
 *  they are literal-text substitutions that cannot form structure). `=` is
 *  escaped because `==…==` is Quoll's inline highlight mark (like `~~` for
 *  strikethrough); without it a pasted cell containing literal `==x==` would
 *  round-trip into a live highlight. Escaping every `=` (not only `==` pairs)
 *  mirrors the `~` handling and is safe — `\=` renders as a literal `=`.
 *  `|` is escaped in prose too: `h1 | h2` over a delimiter-shaped line would form a
 *  table. `>` is not: it is inert mid-line, and the callers handle it at a line start.
 *
 *  Text that a parser could still link by itself is escaped further (AUTOLINK).
 *  `a|b`→`a\|b`; `a\b`→`a\\b`; `a\|b`→`a\\\|b`; `[x](y)`→`\[x\](y)`; `&copy;`→`\&copy;`; `==x==`→`\=\=x\=\=`. */
export function escapeText(text: string): string {
  const source = escapeMarks(text);
  return AUTOLINK.test(source) ? escapeAutolinks(source) : source;
}

function escapeMarks(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/[`*_[\]<~|&=]/g, "\\$&");
}

// The least a parser needs for a web link of its own, in escaped source.
const AUTOLINK = /(?<!\w)(?:https?:\/\/|www\.)[\w-]+\./i;

/** Escape `:`, `.` and `@`, without which no parser links text by itself, and `^`,
 *  Quoll's superscript mark, which a URL can hold. */
function escapeAutolinks(source: string): string {
  return source.replace(/[:.@^]/g, "\\$&");
}

// The scheme, user information, host and port of a raw URL. An `http(s)://` one must not
// follow an ASCII letter or digit. A `www.` one must also not sit inside a path, another
// URL, an email address or a longer name. User information goes on to the last `@`
// before a `/`, `?` or `#`.
const USER_INFO = String.raw`[a-z\d_.~!$&'()*+,;=:%@-]*@`;
const IPV6 = String.raw`\[[\da-f.]*:[\da-f:.]*\]`;
const HTTP_HOST = String.raw`(?:[\p{L}\p{N}]|%[\da-f]{2})[\p{L}\p{M}\p{N}_.%-]*`;
const HTTP_HEAD = String.raw`(?<![a-z\d])https?:\/\/(?:${USER_INFO})?(?:${IPV6}|${HTTP_HOST})(?::\d+)?`;
const WWW_HEAD = String.raw`www\.(?<![a-z\d/.@\\-]_*www\.)[\p{L}\p{M}\p{N}_.-]+(?::\d+)?`;
const RAW_URL_HEAD = new RegExp(`${HTTP_HEAD}|${WWW_HEAD}`, "giu");

const TEXT_AFTER_HOST =
  /(\.[a-z]{2,})(?![\p{Script=Latin}\p{M}])[^\p{ASCII}][^.:@]*(?::\d+)?\.*$/iu;

/** `head` without the text that follows a host with no space (`https://e.testを`). A top
 *  level domain does not mix ASCII with another script, so a last label that starts in
 *  ASCII ends there. Accented Latin letters do go on (`.vermögensberatung`). */
function trimHead(head: string): string {
  return head.replace(TEXT_AFTER_HOST, "$1");
}

/** GFM links a `www.` host only when at least two labels follow the `www.` and the
 *  last two have no `_`. */
function isWwwHost(head: string): boolean {
  const labels = head.replace(/(?<!\.)\.*(?::\d+)?$/, "").split(".");
  return labels.length > 2 && labels.every(Boolean) && !/_/.test(labels.slice(-2).join());
}

// The URLs that stay bare: each parser reads the whole run, but for the punctuation that
// ends it. `;` is not in that punctuation: a parser may keep it (`https://e.test/a;`).
const PLAIN_URL =
  /^(?:https?:\/\/|www\.)[a-zA-Z\d][a-zA-Z\d-]*(?:\.[a-zA-Z\d-]+)+(?::\d+)?(?:\/(?:[a-zA-Z\d/.%+,:;?!#@$-]*[a-zA-Z\d/])?)?[.,:!?]*$/;

// An email address that a parser reads whole, so that it links no `www.` in it.
const PLAIN_EMAIL =
  /^(?!www\.)[a-zA-Z\d][a-zA-Z\d.+-]{0,63}@[a-zA-Z\d-]+(?:\.[a-zA-Z\d-]*[a-zA-Z\d])+[.,:;!?]*$/;

/** Is `url` over the length Quoll opens? The renderer would refuse such a link and show
 *  its source, so it is written as text. */
function isTooLong(url: string): boolean {
  return urlTarget(url).length > MAX_HREF_LENGTH;
}

/** Can this whitespace-free token stay bare between `prev` and `next` (as in
 *  splitRawUrls)? A bare URL would take in the marks next to it; an email address would not.
 *  But a `_` before or a `-` after an address can lose its emphasis (demotePunctuation in
 *  inline-runs.ts), and then keeps a parser from reading the address. */
export function staysBare(token: string, prev: string, next: string): boolean {
  return (
    (prev === "" && next === "" && PLAIN_URL.test(token) && !isTooLong(token)) ||
    (prev !== "_" && next !== "-" && PLAIN_EMAIL.test(token))
  );
}

/** Stands for a `<` before whitespace (`< URL>`). Tokens hold no space, so no mark in one
 *  is mistaken for it. */
const SPACED_ANGLE = " ";

// Closing marks and the openers each can close. `"`, `'` and backticks close themselves,
// and are not here. `“` and `‘` close in some languages (`„…“`); with nothing to close,
// they open.
const OPENER_OF: Readonly<Record<string, string>> = {
  "]": "[",
  ")": "(",
  ">": `${SPACED_ANGLE}<`,
  "}": "{",
  "”": "“„",
  "“": "„",
  "’": "‘‚",
  "‘": "‚",
  "»": "«",
  "›": "‹",
  "」": "「",
  "』": "『",
  "）": "（",
  "】": "【",
  "》": "《",
  "〉": "〈",
  "］": "［",
  "｝": "｛",
  "＞": "＜",
  "〕": "〔",
  "｣": "｢",
};
const OPENERS = new Set(Object.values(OPENER_OF).join(""));
const MARKS = new RegExp(
  `\`+|["'${[...Object.keys(OPENER_OF), ...OPENERS].join("").replace(/[[\]]/g, "\\$&")}]`,
  "g"
);
const WORD_CHAR = /[\p{L}\p{N}]/u;
const BACKTICKS = /`+/y;
const WORD_GOES_ON = /[\p{Script=Latin}\d%]/u; // `%`: percent-encoded
// A `'…'` that belongs to the URL, where a value starts (`q='a'`, `f('a','b')`).
const OWN_QUOTES = /(?<=[=(,])'[^',;()<]*'/y;

/** What is still open at a point in the text: how many of each opener in OPENER_OF,
 *  whether a `"` or `'` is (1), and the length of an open backtick run. A closing
 *  character that could belong to a URL or to the text around it is left to the text
 *  when its opener is open where the URL starts. */
export type Opened = Record<string, number>;

export function nothingOpened(): Opened {
  const opened: Opened = { '"': 0, "'": 0, "`": 0 };
  for (const opener of OPENERS) {
    opened[opener] = 0;
  }
  return opened;
}

/** Forget a `<` before whitespace. It opens only for a URL that is the very next word: before
 *  anything else it can be a less-than sign (`1 < 2`). */
export function dropSpacedAngle(opened: Opened): void {
  opened[SPACED_ANGLE] = 0;
}

/** The open mark that `mark` closes, if any. */
function openerOf(mark: string, opened: Opened): string | undefined {
  const openers = OPENER_OF[mark];
  return openers && [...openers].find((opener) => opened[opener] > 0);
}

function isApostrophe(mark: string, after: string): boolean {
  return (mark === "'" || mark === "’") && WORD_GOES_ON.test(after);
}

/** Update `opened` for the text `token[from, to)`. A URL follows it unless `to` is
 *  the end of the token. `prev` and `next` are the characters around the token, ""
 *  for whitespace. */
function trackOpened(
  token: string,
  from: number,
  to: number,
  opened: Opened,
  prev: string,
  next: string
): void {
  for (const { 0: mark, index } of token.slice(from, to).matchAll(MARKS)) {
    const before = token[from + index - 1] ?? prev;
    const after = token[from + index + 1] ?? next; // "" where whitespace or the end follows
    const opener = openerOf(mark, opened);
    if (mark === "’" && WORD_CHAR.test(before) && isApostrophe(mark, after)) {
      // Closes nothing.
    } else if (opener !== undefined) {
      opened[opener]--;
    } else if (mark[0] === "`") {
      // As in a code span, only a run of the same length closes.
      opened["`"] = opened["`"] === 0 ? mark.length : opened["`"] === mark.length ? 0 : opened["`"];
    } else if (mark === '"' || mark === "'") {
      const beforeUrl = from + index + 1 === to && to < token.length;
      const apostrophe = mark === "'" && WORD_CHAR.test(before);
      if (beforeUrl) {
        opened[mark] = 1;
      } else if (opened[mark] > 0) {
        opened[mark] = apostrophe && isApostrophe(mark, after) ? 1 : 0;
      } else {
        opened[mark] = after !== "" && !apostrophe ? 1 : 0;
      }
    } else if (OPENERS.has(mark) && (mark !== "<" || after !== "")) {
      opened[mark]++;
    }
  }
}

/** The end of the raw URL whose scheme and host are `token[start, headEnd)`, as in
 *  GFM: up to whitespace or `<`, without trailing punctuation, an unmatched `)` or a
 *  character reference. Punctuation outside ASCII is trailing punctuation too.
 *
 *  The first closer of a mark in `opened` also ends it, except an apostrophe or the closer
 *  of a mark that opened inside the URL. Linear in the URL, not the token: a token can
 *  hold many URLs. */
function rawUrlEnd(token: string, start: number, headEnd: number, opened: Opened): number {
  let end = headEnd;
  const inner: Opened = {}; // marks that opened inside the URL
  let ownQuote = -1; // where the last OWN_QUOTES in the URL closes
  let unmatched = 0; // `)` minus `(` inside the URL
  if (/[/?#]/.test(token[end] ?? "")) {
    for (; end < token.length && !/[<\p{Cc}]/u.test(token[end]); end++) {
      const ch = token[end];
      const own = openerOf(ch, inner);
      OWN_QUOTES.lastIndex = end;
      if (ch === "'" && end > ownQuote && OWN_QUOTES.test(token)) {
        ownQuote = OWN_QUOTES.lastIndex - 1;
      } else if (end === ownQuote || isApostrophe(ch, token[end + 1] ?? "")) {
        // Part of the URL.
      } else if (own !== undefined) {
        inner[own]--;
      } else if (
        openerOf(ch, opened) !== undefined ||
        ((ch === '"' || ch === "'") && opened[ch] > 0)
      ) {
        break;
      } else if (OPENERS.has(ch)) {
        inner[ch] = (inner[ch] ?? 0) + 1;
      } else if (ch === "`") {
        BACKTICKS.lastIndex = end;
        const run = BACKTICKS.exec(token)?.[0].length ?? 1;
        if (run === opened[ch]) {
          break;
        }
        end += run - 1;
      }
      unmatched += ch === ")" ? 1 : ch === "(" ? -1 : 0;
    }
  }
  for (;;) {
    const last = token[end - 1];
    if (/[?!.,:*_~]|(?!\p{ASCII})\p{P}/u.test(last)) {
      end--;
    } else if (last === ")" && unmatched > 0) {
      unmatched--;
      end--;
    } else if (last === ";") {
      const amp = start + token.slice(start, end).lastIndexOf("&");
      if (amp < start || !/^&(?:#\d+|#x[a-f\d]+|\w+);$/.test(token.slice(amp, end))) {
        return end;
      }
      end = amp;
    } else {
      return end;
    }
  }
}

/** Where GFM leads a raw URL. */
function urlTarget(url: string): string {
  return /^www\./i.test(url) ? `http://${url}` : url;
}

/** Write a raw URL as a link that shows `url` and leads where GFM would lead it.
 *
 *  `<url>` shows its own destination, so it fits only a URL that needs no encoding.
 *  One with a `>`, a `\` or text shaped like a character reference, or without a
 *  scheme (`www.`), is written `[url](destination)`. So is one with a `|`: a table row
 *  needs it escaped, and `<…>` cannot hold an escape. */
function urlSource(url: string): string {
  // Strip the brackets encodeMarkdownDestination puts around parentheses: `<…>` has
  // its own here, and the cell renderer does not read `(<…>)`.
  const destination = encodeMarkdownDestination(urlTarget(url))
    .replace(/^<|>$/g, "")
    .replace(/\|/g, "&#124;");
  if (destination === url) {
    return `<${url}>`;
  }
  return `[${escapeAutolinks(escapeMarks(url))}](${destination.replace(/\(/g, "&#40;").replace(/\)/g, "&#41;")})`;
}

export interface TextPart {
  readonly text: string;
  /** `bare`: text to write as it is. `link`: a raw URL. `text`: any other text. */
  readonly kind: "bare" | "link" | "text";
}

/** The source of a part. */
export function partSource({ kind, text }: TextPart): string {
  return kind === "bare" ? text : kind === "link" ? urlSource(text) : escapeText(text);
}

/** Split a whitespace-free token into text and raw URLs, updating `opened`. Call it on
 *  every token of a text, in order.
 *
 *  `prev` and `next` are the characters the token touches in separately written source
 *  (emphasis, code, a link, a line break), "" for none. */
export function splitRawUrls(
  token: string,
  opened: Opened,
  prev = "",
  next = ""
): readonly TextPart[] {
  if (staysBare(token, prev, next)) {
    dropSpacedAngle(opened);
    return [{ kind: "bare", text: token }];
  }
  const parts: TextPart[] = [];
  const before = prev.trim();
  const after = next.trim();
  let textFrom = 0; // start of the text not in `parts` yet
  let from = 0; // end of the last URL
  RAW_URL_HEAD.lastIndex = 0;
  for (let match = RAW_URL_HEAD.exec(token); match; match = RAW_URL_HEAD.exec(token)) {
    const head = trimHead(match[0]);
    const headEnd = match.index + head.length;
    // `www.me.you@e.test` is an email address.
    if (/^www/i.test(head) && (!isWwwHost(head) || token[headEnd] === "@")) {
      continue;
    }
    if (from === 0 && match.index > 0) {
      dropSpacedAngle(opened); // the token starts with other text
    }
    if (match.index === 0 && (before === '"' || before === "'")) {
      // A quote right before a URL opens, also where the style changes between them.
      opened[before] = 1;
    }
    trackOpened(token, from, match.index, opened, before, after);
    from = rawUrlEnd(token, match.index, headEnd, opened);
    RAW_URL_HEAD.lastIndex = from;
    const url = token.slice(match.index, from);
    if (isTooLong(url)) {
      continue;
    }
    if (match.index > textFrom) {
      parts.push({ kind: "text", text: token.slice(textFrom, match.index) });
    }
    parts.push({ kind: "link", text: url });
    textFrom = from;
  }
  if (from === 0) {
    dropSpacedAngle(opened); // the token holds no URL
  }
  trackOpened(token, from, token.length, opened, before, after);
  opened[SPACED_ANGLE] = after === "" && token.endsWith("<") ? 1 : 0;
  if (textFrom < token.length) {
    parts.push({ kind: "text", text: token.slice(textFrom) });
  }
  return parts;
}
