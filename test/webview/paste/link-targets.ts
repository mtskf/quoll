import { gfmParser } from "../../../src/markdown/gfm-parser.js";
import { decodeMarkdownDestination } from "../../../src/markdown/url-decode.js";

/** Every link target the Markdown parser reads from `md`. A backslash is a
 *  literal URL character in an autolink, so one that reached the URL stays in the
 *  result; decodeMarkdownDestination alone would undo it and hide the damage.
 *  Character references count only in the `<…>` and `[…](…)` forms. */
export function linkTargets(md: string): string[] {
  const targets: string[] = [];
  gfmParser.parse(md).iterate({
    enter: (node) => {
      if (node.name === "URL") {
        const url = md.slice(node.from, node.to);
        const parent = node.node.parent?.name;
        const decodes = (parent === "Autolink" || parent === "Link") && !url.includes("\\");
        targets.push(decodes ? decodeMarkdownDestination(url) : url);
      }
    },
  });
  return targets;
}
