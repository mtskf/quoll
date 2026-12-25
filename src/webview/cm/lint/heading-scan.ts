import { headingAt } from "../headings.js";
import { type Steps, walkTree } from "./steps.js";
import type { LezerTree } from "./types.js";

/** `collectHeadings` (../headings.ts) as pausable steps. */
export function* collectHeadingSteps(
  tree: LezerTree
): Steps<{ level: number; from: number; to: number }[]> {
  const headings: { level: number; from: number; to: number }[] = [];
  yield* walkTree(tree, (node) => {
    const heading = headingAt(node);
    if (heading) {
      headings.push(heading);
    }
    return undefined;
  });
  return headings;
}
