// Raw URLs in pasted text, shared by the table converter (html-table-to-gfm.ts) and
// the prose serializer (inline-runs.ts). Pure and DOM-free.
//
// Pasted text is escaped so that it stays literal, but a backslash inside a raw
// `http(s)://` / `www.` URL is part of the URL, not an escape, and so is one right
// AFTER it (`https://e.test/a\*\*`). So the URLs that escaping, or the source around
// them, would damage are found here and written as explicit links.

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
 *  `a|b`→`a\|b`; `a\b`→`a\\b`; `a\|b`→`a\\\|b`; `[x](y)`→`\[x\](y)`; `&copy;`→`\&copy;`; `==x==`→`\=\=x\=\=`. */
export function escapeText(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/[`*_[\]<~|&=]/g, "\\$&");
}

// The scheme, user information, host and port of a raw URL. An `http(s)://` one must not
// follow an ASCII letter or digit. A `www.` one must also not sit inside a path, another
// URL, an email address or a longer name.
//
// Any host may follow user information, so that a host this pattern cannot read never
// leaves the user information to pass for one. The exception is an address or a handle
// after the URL (`https://e.test,me@e.test`): a separator, or text in another script,
// right after the host or port, with no `:` between it and the `@`, and neither an IPv6
// host nor a port, path, query or fragment after the `@`. A query or fragment starts
// with an ASCII letter or digit, after no more than route marks (`#!/a`), so that what
// ends or follows the sentence (`?”`, `?です`) is not one. A path after a name with no
// dot does not count right after a separator and `@` (`(@types/node)`).
const HOST_CHARS = String.raw`[\p{L}\p{M}\p{N}_.%-]*`;
const HTTP_HOST = String.raw`(?:[\p{L}\p{N}]|%[\da-f]{2})${HOST_CHARS}`;
const USER_CHAR = String.raw`\p{L}\p{M}\p{N}_.%~!$&'()*+,;=-`;
const DOMAIN = String.raw`(?:localhost|[\p{L}\p{M}\p{N}_%-]+\.${HOST_CHARS})`;
const SUFFIX = String.raw`(?:\/|[?#][!\/&=_:~-]*[a-z\d%])`;
const URL_GOES_ON = String.raw`(?:\[|${HOST_CHARS}:\d|(?:${DOMAIN}|(?<![,;()']@)${HOST_CHARS})${SUFFIX})`;
const NOT_LATIN = String.raw`(?![\p{Script=Latin}\p{M}])[^\p{ASCII}]`;
const SCRIPT_CHANGE = String.raw`(?=${NOT_LATIN})(?<=\.[a-z]{2,63})`;
const HOST_ENDS = String.raw`(?:(?::\d+)?[,;()']|:\d+${NOT_LATIN}|${SCRIPT_CHANGE})`;
// Up to the first change of script only: trying each one in turn would be quadratic.
const FIRST_HOST = String.raw`(?=[\p{L}\p{N}%])(?:(?!${SCRIPT_CHANGE})[\p{L}\p{M}\p{N}_.%-])+`;
const THEN_ADDRESS = `${FIRST_HOST}${HOST_ENDS}[${USER_CHAR}]*@(?!${URL_GOES_ON})`;
const IPV6 = String.raw`\[[\da-f.]*:[\da-f:.]*\]`;
const USER_INFO = `(?!${THEN_ADDRESS})[:@${USER_CHAR}]*@`;
const AFTER_USER_INFO = `${USER_INFO}(?:${IPV6}|${HOST_CHARS})`;
const HTTP_HEAD = String.raw`(?<![a-z\d])https?:\/\/(?:${AFTER_USER_INFO}|${IPV6}|${HTTP_HOST})(?::\d+)?`;
const WWW_HEAD = String.raw`www\.(?<![a-z\d/.@\\-]_*www\.)[\p{L}\p{M}\p{N}_.-]+(?::\d+)?`;
const RAW_URL_HEAD = new RegExp(`${HTTP_HEAD}|${WWW_HEAD}`, "giu");

const TEXT_AFTER_HOST = new RegExp(String.raw`(\.[a-z]{2,})${NOT_LATIN}[^.:@]*(?::\d+)?\.*$`, "iu");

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

// The start of a bare URL as the editor's parser (@lezer/markdown) reads it. It goes on
// after this only where a `/` follows.
const PARSER_HEAD = /(?:https?:\/\/|www\.)([\w-]+(?:\.[\w-]+)+)(?::\d+)?/y;

// It links two labels or more, the last two without a `_`.
const PARSER_HOST = /(?:^|\.)[^._]+\.[^._]+$/;

// What the editor's parser may link by itself: web URLs, whose labels are the group, then
// email addresses, which can hold a `www.` it does not link. Each match takes in all the
// labels, so that a long name is read once. For escaped text: none starts at a `_`.
const PARSER_LINK =
  /(?<!\w)(?!_)(?:(?:www\.|https?:\/\/)([\w-]+(?:\.[\w-]+)*)|(?:mailto:|xmpp:)?[\w.+-]{1,100}@[\w-]+\.[\w.-]+(?<![_-])(?![\w.-]))/gi;

// User information, which the editor's parser takes for the host of a bare URL.
const HAS_USER_INFO = new RegExp(`https?://${USER_INFO}`, "iu");

// The rest of an email address (its local part is at most 64 characters long). A `/`, `?`
// or `#` right after a host belongs to a URL (`www.e.test/@me`), but not after `mailto:`.
const EMAIL_REST =
  /(?:(?![/?#])|(?<=(?:mailto|xmpp):www\.[^/?#@:]{1,253}))[\w.!#$%&'*+/=?^`{|}~-]{0,64}@/iy;

const WIDE_OPENER = /[「『（【《〈［]/;
const WIDE_CLOSER = /[」』）】》〉］]/;
const WORD_CHAR = /[\p{L}\p{N}]/u;
const BACKTICKS = /`+/y;

/** What is still open at a point in the text: how many `[` and `<`, whether a `"`
 *  or `'` is (1), and the length of an open backtick run. A closing character that
 *  could belong to a URL or to the text around it is left to the text when its
 *  opener is open where the URL starts. */
export type Opened = Record<"[" | "<" | '"' | "'" | "`", number>;

export function nothingOpened(): Opened {
  return { "[": 0, "<": 0, '"': 0, "'": 0, "`": 0 };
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
  for (const { 0: mark, index } of token.slice(from, to).matchAll(/`+|[[\]<>'"]/g)) {
    const before = token[from + index - 1] ?? prev;
    const after = token[from + index + 1] ?? next; // "" where whitespace or the end follows
    if (mark === "[" || (mark === "<" && after !== "")) {
      opened[mark]++;
    } else if (mark === "]") {
      opened["["] = Math.max(0, opened["["] - 1);
    } else if (mark === ">") {
      opened["<"] = Math.max(0, opened["<"] - 1);
    } else if (mark[0] === "`") {
      // As in a code span, only a run of the same length closes.
      opened["`"] = opened["`"] === 0 ? mark.length : opened["`"] === mark.length ? 0 : opened["`"];
    } else if (mark === '"' || mark === "'") {
      const beforeUrl = from + index + 1 === to && to < token.length;
      const apostrophe = mark === "'" && WORD_CHAR.test(before);
      if (beforeUrl) {
        opened[mark] = 1;
      } else if (opened[mark] > 0) {
        opened[mark] = apostrophe && WORD_CHAR.test(after) ? 1 : 0;
      } else {
        opened[mark] = after !== "" && !apostrophe ? 1 : 0;
      }
    }
  }
}

/** The end of the raw URL whose scheme and host are `token[start, headEnd)`, as in
 *  GFM: up to whitespace or `<`, without trailing punctuation, an unmatched `)` or a
 *  character reference. The closer of a mark in `opened` also ends it, but a `'`,
 *  which URLs do contain, only as its last character. Quotation marks and brackets
 *  outside ASCII end it without a look at `opened`: URLs hold them percent-encoded, or
 *  in pairs (`/a（b）`). Linear in the URL, not the token: a token can hold many URLs. */
function rawUrlEnd(token: string, start: number, headEnd: number, opened: Opened): number {
  let end = headEnd;
  let brackets = 0; // `[` still open inside the URL
  let wide = 0; // `「`, `（` and the like still open inside the URL
  let unmatched = 0; // `)` minus `(` inside the URL
  if (/[/?#]/.test(token[end] ?? "")) {
    for (; end < token.length && !/[<\p{Cc}]/u.test(token[end]); end++) {
      const ch = token[end];
      if (ch === "]" && brackets > 0) {
        brackets--;
      } else if (
        (ch === "]" && opened["["] > 0) ||
        (ch === ">" && opened["<"] > 0) ||
        (ch === '"' && opened[ch] > 0) ||
        /[“”„«»‹›]/.test(ch) ||
        (wide === 0 && WIDE_CLOSER.test(ch))
      ) {
        break;
      } else if (ch === "`") {
        BACKTICKS.lastIndex = end;
        const run = BACKTICKS.exec(token)?.[0].length ?? 1;
        if (run === opened[ch]) {
          break;
        }
        end += run - 1;
      }
      brackets += ch === "[" ? 1 : 0;
      wide += WIDE_OPENER.test(ch) ? 1 : WIDE_CLOSER.test(ch) ? -1 : 0;
      unmatched += ch === ")" ? 1 : ch === "(" ? -1 : 0;
    }
  }
  for (;;) {
    const last = token[end - 1];
    if (/[?!.,:*_~‘’]/.test(last) || (last === "'" && opened[last] > 0)) {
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

/** Escape a raw URL, or text holding one, so that it reads as plain text even inside a
 *  link label. `:`, `.` and `@` too, because a raw URL found there would swallow the
 *  other backslashes, and `^`, Quoll's superscript mark. */
export function escapeUrlText(text: string): string {
  return escapeText(text).replace(/[:.@^]/g, "\\$&");
}

/** Write a raw URL as a link that shows `url` and leads where GFM would lead it.
 *
 *  `<url>` shows its own destination, so it fits only a URL that needs no encoding.
 *  One with a `>`, a `\` or text shaped like a character reference, or without a
 *  scheme (`www.`), is written `[url](destination)`. So is one with a `|`: a table row
 *  needs it escaped, and `<…>` cannot hold an escape. */
export function urlSource(url: string): string {
  // Strip the brackets encodeMarkdownDestination puts around parentheses: `<…>` has
  // its own here, and the cell renderer does not read `(<…>)`.
  const destination = encodeMarkdownDestination(urlTarget(url))
    .replace(/^<|>$/g, "")
    .replace(/\|/g, "&#124;");
  if (destination === url) {
    return `<${url}>`;
  }
  return `[${escapeUrlText(url)}](${destination.replace(/\(/g, "&#40;").replace(/\)/g, "&#41;")})`;
}

/** Does `text` hold something a parser may read as a raw URL? */
export function mayHoldRawUrl(text: string): boolean {
  return /https?:\/\/|www\./i.test(text);
}

/** The start and the end of the host of the next raw URL, from `RAW_URL_HEAD.lastIndex`. */
function nextHead(token: string): { index: number; end: number } | null {
  for (let head = RAW_URL_HEAD.exec(token); head; head = RAW_URL_HEAD.exec(token)) {
    const start = trimHead(head[0]);
    const end = head.index + start.length;
    EMAIL_REST.lastIndex = end;
    if (!/^www/i.test(start) || (isWwwHost(start) && !EMAIL_REST.test(token))) {
      return { index: head.index, end };
    }
  }
  return null;
}

/** Would the editor's parser read a web URL in `text`, which holds none for the scanner
 *  (`/var/www.e.test/`, `www.me.you@e.test`)? It would link it, with the source that
 *  follows. */
function parserLinksText(text: string): boolean {
  // As written: an escape in an email address keeps the parser from reading it whole.
  for (const [link, labels] of escapeText(text).matchAll(PARSER_LINK)) {
    if (/^(?:www|http)/.test(link) && PARSER_HOST.test(labels ?? "")) {
      return true;
    }
  }
  return false;
}

/** Would the editor's parser read other URLs in a bare `token` than the scanner does? */
function parserMisreadsToken(token: string): boolean {
  let from = 0;
  RAW_URL_HEAD.lastIndex = 0;
  for (let head = nextHead(token); head; head = nextHead(token)) {
    const end = rawUrlEnd(token, head.index, head.end, nothingOpened());
    PARSER_HEAD.lastIndex = head.index;
    const read = PARSER_HEAD.exec(token);
    const sameUrl =
      read !== null && PARSER_HOST.test(read[1])
        ? token[PARSER_HEAD.lastIndex] === "/"
          ? /^[?!.,:)]*$/.test(token.slice(end)) // else its path goes on after `end`
          : PARSER_HEAD.lastIndex >= end
        : !parserLinksText(token.slice(head.index, end)); // a URL in the path
    if (!sameUrl || parserLinksText(token.slice(from, head.index))) {
      return true;
    }
    from = end;
    RAW_URL_HEAD.lastIndex = end;
  }
  return parserLinksText(token.slice(from));
}

/** Can a URL in this whitespace-free token stay bare, as far as the token itself goes?
 *  Not when the token needs an escape, holds a quote or `>` that would join the URL, or
 *  reads differently to the editor's parser. */
export function staysBare(token: string): boolean {
  return (
    escapeText(token) === token &&
    !/['">]/.test(token) &&
    !HAS_USER_INFO.test(token) &&
    !parserMisreadsToken(token)
  );
}

export interface TextPart {
  readonly text: string;
  /** Write it with `urlSource`, not `escapeText`. */
  readonly isUrl: boolean;
  /** Text to write with `escapeUrlText`: the parser would read a URL in it. */
  readonly unlink?: boolean;
}

function textPart(text: string): TextPart {
  return { text, isUrl: false, unlink: parserLinksText(text) };
}

/** Split a whitespace-free token into text and the raw URLs that need an explicit link,
 *  updating `opened`. Call it on every token of a text, in order.
 *
 *  `prev` and `next` are the characters the token touches in separately written source
 *  (emphasis, code, a link, a line break), "" for none. That source would join a bare
 *  URL. A URL stays in the text when it touches nothing and `staysBare`. So does a URL
 *  over the length Quoll opens: the renderer would refuse the link and show its source. */
export function splitRawUrls(
  token: string,
  opened: Opened,
  prev = "",
  next = ""
): readonly TextPart[] {
  if (prev === "" && next === "" && staysBare(token)) {
    return [{ text: token, isUrl: false }];
  }
  const parts: TextPart[] = [];
  const before = prev.trim();
  const after = next.trim();
  let textFrom = 0; // start of the text not in `parts` yet
  let from = 0; // end of the last URL
  RAW_URL_HEAD.lastIndex = 0;
  for (let head = nextHead(token); head; head = nextHead(token)) {
    trackOpened(token, from, head.index, opened, before, after);
    from = rawUrlEnd(token, head.index, head.end, opened);
    RAW_URL_HEAD.lastIndex = from;
    const url = token.slice(head.index, from);
    if (urlTarget(url).length > MAX_HREF_LENGTH) {
      continue;
    }
    if (head.index > textFrom) {
      parts.push(textPart(token.slice(textFrom, head.index)));
    }
    parts.push({ text: url, isUrl: true });
    textFrom = from;
  }
  trackOpened(token, from, token.length, opened, before, after);
  if (textFrom < token.length) {
    parts.push(textPart(token.slice(textFrom)));
  }
  return parts;
}
