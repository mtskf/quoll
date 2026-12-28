/** The text a named character reference (`&eacute;`) stands for, or null when it is
 *  not one CommonMark knows. The full HTML5 name table is the browser's own, read
 *  through DOMParser, rather than ~2,000 names in the bundle. The pattern lets only
 *  `&name;` reach the parser, so no tag can, and only text is read back.
 *
 *  The HTML parser also accepts some legacy names without their `;` and so reads
 *  `&notit;` as `¬it;`, which CommonMark leaves literal. A `;` left at the end
 *  tells that apart: a real match consumes it, and only `&semi;` stands for one.
 *
 *  The `<p>` keeps `&Tab;` and `&NewLine;`: the parser drops whitespace that comes
 *  before any body content. */
export function decodeNamedEntity(raw: string): string | null {
  if (!/^&[a-z][a-z0-9]*;$/i.test(raw)) {
    return null;
  }
  const text = new DOMParser().parseFromString(`<p>${raw}</p>`, "text/html").body.textContent;
  return !text || (text.endsWith(";") && text !== ";") ? null : text;
}
