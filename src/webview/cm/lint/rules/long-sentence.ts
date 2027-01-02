import { t } from "../../../l10n.js";
import { collectProseParagraphs, countWords } from "../prose-scan.js";
import type { Steps } from "../steps.js";
import type { LintContext, LintDiagnostic, LintRule } from "../types.js";

// Flag a sentence longer than this many words. 30 is a common readability
// threshold (write-good / iA Writer territory); a module const so it is easy to
// retune and is referenced once.
const MAX_WORDS = 30;

// Sentence terminator: one or more of . ! ? followed by whitespace or end. New
// regex per call (no shared lastIndex). Abbreviations ("e.g.", "3.14") can
// mis-split, but the effect is only a slightly different word count on an
// advisory info squiggle — acceptable, and kept simple on purpose. The lookbehind
// keeps a long run that ends no sentence linear: without it the match is retried from
// every character of the run.
function terminatorRegex(): RegExp {
  return /(?<![.!?])[.!?]+(?=\s|$)/g;
}

export const longSentence: LintRule = function* (ctx: LintContext): Steps<LintDiagnostic[]> {
  const diagnostics: LintDiagnostic[] = [];
  for (const para of yield* collectProseParagraphs(ctx.tree, ctx.text)) {
    yield;
    const text = para.text;

    // Emit a diagnostic for the sentence spanning [start, end) if it is too long,
    // trimming leading whitespace so the underline starts at the first word.
    const consider = (start: number, end: number): void => {
      let a = start;
      while (a < end && /\s/.test(text.charAt(a))) {
        a += 1;
      }
      if (a >= end) {
        return; // whitespace-only tail
      }
      const count = countWords(text.slice(a, end));
      if (count > MAX_WORDS) {
        diagnostics.push({
          from: para.from + a,
          to: para.from + end,
          severity: "info",
          code: "long-sentence",
          message: t("Long sentence ({0} words); consider splitting it.", count),
        });
      }
    };

    const re = terminatorRegex();
    let start = 0;
    let m: RegExpExecArray | null = re.exec(text);
    while (m !== null) {
      const end = m.index + m[0].length;
      consider(start, end);
      start = end;
      m = re.exec(text);
    }
    if (start < text.length) {
      consider(start, text.length); // trailing sentence with no terminator
    }
  }
  return diagnostics;
};
