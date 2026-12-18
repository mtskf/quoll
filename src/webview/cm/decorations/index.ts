export type { ArbitrateInput } from "./orchestrator.js";
// Exported for tests.
export {
  arbitrate,
  createSyntaxReveal,
  quollBlockReplaceZones,
  quollSyntaxExclusionZones,
} from "./orchestrator.js";
export type { BuildContext, DecorationProvider } from "./types.js";

import { codeRefReveal } from "../code-ref/code-ref-reveal.js";
import { fencedCodeReveal } from "../fenced-code/fenced-code-reveal.js";
import { taskCheckboxReveal } from "../task-checkbox/task-checkbox-reveal.js";
import { blockquoteReveal } from "./blockquote-reveal.js";
import { bulletMarkerReveal } from "./bullet-marker-reveal.js";
import { headingReveal } from "./heading-reveal.js";
import { inlineMarkReveal } from "./inline-mark-reveal.js";
import { linkReveal } from "./link-reveal.js";
import { numericEntityReveal } from "./numeric-entity-reveal.js";
import { createSyntaxReveal } from "./orchestrator.js";
import { setextNascentReveal } from "./setext-nascent-reveal.js";
import { thematicBreakReveal } from "./thematic-break-reveal.js";

/** Module-level stable array — captured once by createSyntaxReveal() so the
 *  ViewPlugin doesn't see a fresh provider list per render. Order is not a
 *  priority claim (review fix #4 from C4a — arbitration is by exclusion zone
 *  only, not by layer order); each new provider is appended to keep the diff
 *  minimal (heading/blockquote/inline/link in C4, task-checkbox in C5,
 *  bullet-marker dot, fenced-code as block-style.ts's fence-mark companion,
 *  thematic-break last). */
// Exported for tests.
export const syntaxRevealProviders = [
  headingReveal,
  blockquoteReveal,
  inlineMarkReveal,
  linkReveal,
  taskCheckboxReveal,
  bulletMarkerReveal,
  fencedCodeReveal,
  // Thematic break (`---`/`***`/`___`) → rule widget; frontmatter opener +
  // setext underlines are excluded (exclusion zone / node-name match).
  thematicBreakReveal,
  // Lone `-`/`=` setext underline being typed under a paragraph → de-style the
  // heading so it reads as a nascent bullet list, not a heading.
  setextNascentReveal,
  // Clickable affordance for a path-shaped inline-code code reference
  // (`src/foo.ts:42`). Display-only mark; click-to-open is wired separately
  // in cm/code-ref/code-ref-handlers.ts.
  codeRefReveal,
  numericEntityReveal,
] as const;

/** The single extension entry `editor.ts` registers. Bundles every
 *  reveal-only syntax provider (heading, blockquote, inline-mark, link,
 *  task-checkbox as of C5) behind the orchestrator's arbitration. Later
 *  slices that need additional DOM (e.g. C6b–d table, C7 image) extend
 *  this same array — there is no separate composition entry. */
export function quollSyntaxReveal() {
  return createSyntaxReveal(syntaxRevealProviders);
}
