import { collectHeadingSteps } from "../heading-scan.js";
import type { Steps } from "../steps.js";
import type { LintContext, LintDiagnostic, LintRule } from "../types.js";

// MD001-equivalent: heading levels must not jump by more than one. A document
// that goes h1 -> h3 (skipping h2) gets a warning on the h3 line. Setext
// headings (=== / ---) are out of scope here, matching heading-reveal.ts.
export const headingIncrement: LintRule = function* (ctx: LintContext): Steps<LintDiagnostic[]> {
  const headings = yield* collectHeadingSteps(ctx.tree);

  const diagnostics: LintDiagnostic[] = [];
  let prevLevel = 0;
  for (const h of headings) {
    yield;
    if (prevLevel !== 0 && h.level > prevLevel + 1) {
      diagnostics.push({
        from: h.from,
        to: h.to,
        severity: "warning",
        code: "heading-increment",
        message: `Heading levels should increment by one: an h${prevLevel} is followed by an h${h.level} (expected h${prevLevel + 1} or lower).`,
      });
    }
    prevLevel = h.level;
  }
  return diagnostics;
};
