// Pure detection for workspace-relative code references. The host RE-VALIDATES
// the resulting path independently — this output is never trusted.

import { isAllowedUrl } from "../../../markdown/url-allowlist.js";
import { MAX_CODE_REFERENCE_LINE, MAX_HREF_LENGTH } from "../../../shared/protocol.js";

export type CodeReference = { path: string; line?: number; col?: number };
export type ParseCodeReferenceOptions = { requirePathSeparator: boolean };

const SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;
const LINE_COL_SUFFIX_RE = /:(\d+)(?::(\d+))?$/;
// Characters no portable filename contains; they mark markup (`</td></tr>`).
const NON_FILENAME_CHAR_RE = /[<>"|?*]/;
const LETTER_RE = /\p{L}/u;

function inRange(n: number): boolean {
  return Number.isInteger(n) && n >= 1 && n <= MAX_CODE_REFERENCE_LINE;
}

// Exported for tests.
export function parseCodeReference(
  text: string,
  opts: ParseCodeReferenceOptions
): CodeReference | null {
  const s = text.trim();
  if (s === "" || /\s/.test(s)) {
    return null;
  }
  let path = s;
  let line: number | undefined;
  let col: number | undefined;
  const suffix = LINE_COL_SUFFIX_RE.exec(s);
  if (suffix !== null) {
    const l = Number.parseInt(suffix[1], 10);
    const c = suffix[2] !== undefined ? Number.parseInt(suffix[2], 10) : undefined;
    if (!inRange(l) || (c !== undefined && !inRange(c))) {
      return null;
    }
    path = s.slice(0, suffix.index);
    line = l;
    col = c;
  }
  if (path === "" || SCHEME_RE.test(path) || path.startsWith("/") || path.includes("\\")) {
    return null;
  }
  if (opts.requirePathSeparator && !path.includes("/")) {
    return null;
  }
  const ref: CodeReference = { path };
  if (line !== undefined) {
    ref.line = line;
  }
  if (col !== undefined) {
    ref.col = col;
  }
  return ref;
}

/** Inline code is mostly prose, and plenty of prose holds a slash
 *  (`application/json`, `and/or`, `TCP/IP`, `1/2/3`, `</td></tr>`). Treat a
 *  token as a file reference only when its last segment carries an extension
 *  with a letter in it (`foo.ts`, `.eslintrc` — not `v1.3`), or the path runs
 *  three segments deep and ends in a name with a letter (`a/b/Makefile` — not
 *  `2026/12/03`). Three-word alternations (`yes/no/maybe`) still pass: they are
 *  indistinguishable from a directory path such as `src/lib/utils`.
 *  Plain string scans only — the input is an unbounded inline code span, so no
 *  backtracking regex. */
function looksLikeFilePath(path: string): boolean {
  if (NON_FILENAME_CHAR_RE.test(path)) {
    return false;
  }
  const segments = path.split("/");
  const last = segments[segments.length - 1];
  const dot = last.lastIndexOf(".");
  const extension = dot === -1 ? "" : last.slice(dot + 1);
  return LETTER_RE.test(extension) || (segments.length >= 3 && LETTER_RE.test(last));
}

/** The inline-code surface gate: a path-separated, file-shaped, non-.md,
 *  allowlist-safe, length-bounded reference. Decoration + click handler both
 *  call this. */
export function parseInlineCodeReference(text: string): CodeReference | null {
  const ref = parseCodeReference(text, { requirePathSeparator: true });
  if (ref === null) {
    return null;
  }
  if (
    ref.path.length > MAX_HREF_LENGTH ||
    !looksLikeFilePath(ref.path) ||
    /\.md$/i.test(ref.path) ||
    !isAllowedUrl(ref.path)
  ) {
    return null;
  }
  return ref;
}
