// Pure host-apply seam: the smallest single contiguous replacement that turns
// oldText into newText, via longest common prefix + suffix trim. Minimal for a
// single contiguous edit (typical typing); for a debounced flush that coalesces
// multiple disjoint edits it returns ONE span covering them (correct, coarser).
//
// Offsets are UTF-16 code units — the unit VS Code's TextDocument.positionAt /
// Range use — so the panel maps {from,to} to Positions with no re-encoding. No
// vscode import keeps this property-testable without a vscode runtime stub.
//
// The longest-common-prefix + suffix-trim core is shared with the webview reseed
// via src/shared/minimal-span.ts; this seam adds only the host-side snap that
// keeps span ends out of CRLF pairs and surrogate pairs (see `splitsUnit`).
// Both are VS Code apply-time behaviours, so the snap is absent webview-side.
import { commonAffixLengths } from "../../shared/minimal-span.js";

export type MinimalEditSpan = { from: number; to: number; insert: string };

export function minimalEditSpan(oldText: string, newText: string): MinimalEditSpan {
  const oldLen = oldText.length;
  const newLen = newText.length;
  let { prefix, suffix } = commonAffixLengths(oldText, newText);
  // Snap each boundary outward until it no longer falls inside an indivisible
  // unit of either string (see `splitsUnit`). Snapping only WIDENS the span, so
  // string equivalence (old.slice(0,from) + insert + old.slice(to) === new) is
  // preserved and from > to can never arise. Prefix chars are common, so
  // checking the prefix boundary in old and new reads the same left neighbour.
  while (prefix > 0 && (splitsUnit(oldText, prefix) || splitsUnit(newText, prefix))) {
    prefix--;
  }
  while (
    suffix > 0 &&
    (splitsUnit(oldText, oldLen - suffix) || splitsUnit(newText, newLen - suffix))
  ) {
    suffix--;
  }
  return { from: prefix, to: oldLen - suffix, insert: newText.slice(prefix, newLen - suffix) };
}

// True when boundary k sits inside a unit the host must never split:
// - a CRLF (s[k-1] is \r, s[k] is \n): VS Code normalizes the EOL of each
//   inserted edit independently, so isolating a lone \r/\n round-trips
//   differently from a whole-document replace. Reachable only when old and new
//   disagree on EOL (mixed-EOL buffers).
// - a surrogate pair (s[k-1] is a high surrogate): VS Code's
//   TextModel.validateRange moves such a range end out of the pair before
//   applying the edit, while the insert text stays as sent — so the bytes that
//   land differ from newText (e.g. "x😀y" -> "x😁y" would corrupt the emoji).
//   Matches validateRange's own test (high surrogate before the position).
function splitsUnit(s: string, k: number): boolean {
  const before = s.charCodeAt(k - 1);
  return (before === 13 && s.charCodeAt(k) === 10) || (before >= 0xd800 && before <= 0xdbff);
}
