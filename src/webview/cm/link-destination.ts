import type { Text } from "@codemirror/state";
import type { SyntaxNode } from "@lezer/common";

/** The destination of an inline Link or Image: the first `URL` child after its `(`
 *  LinkMark, or null for reference form. NOT "the first URL child" — a label
 *  that is itself a bare URL (`[https://a.test](https://b.test)`) parses as a
 *  GFM autolink, so the label carries a `URL` child of its own, before the `(`.
 *  NOT "the URL right after `(`" either — a destination on a blockquote
 *  continuation line has a `QuoteMark` sibling in between. Shared by the click
 *  handler, link-reveal and the heading slugs (headings.ts) so the opened href,
 *  the hidden span and the text left out of an anchor agree. */
export function linkDestination(link: SyntaxNode, doc: Text): SyntaxNode | null {
  let afterParen = false;
  for (let child = link.firstChild; child !== null; child = child.nextSibling) {
    if (afterParen && child.name === "URL") {
      return child;
    }
    if (child.name === "LinkMark" && doc.sliceString(child.from, child.to) === "(") {
      afterParen = true;
    }
  }
  return null;
}
