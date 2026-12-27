import { type Heading, headingAt } from "../headings.js";
import { type Steps, walkTree } from "./steps.js";
import type { LezerTree } from "./types.js";

/** The headings the lint rules check, in document order, as pausable steps. ATX
 *  only: Setext headings are out of scope for both heading rules. No frontmatter
 *  check, because the engine parses the body alone. */
export function* collectAtxHeadingSteps(tree: LezerTree): Steps<Heading[]> {
  const headings: Heading[] = [];
  yield* walkTree(tree, (node) => {
    const heading = headingAt(node);
    if (heading?.kind === "atx") {
      headings.push(heading);
    }
    return undefined;
  });
  return headings;
}
