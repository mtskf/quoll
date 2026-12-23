declare module "commonmark" {
  interface Node {
    readonly type: string;
    readonly literal: string | null;
    /** A fenced code block's info string (possibly empty); null for an indented one. */
    readonly info: string | null;
    /** A link's or image's decoded destination; null for any other node. */
    readonly destination: string | null;
    readonly firstChild: Node | null;
    readonly next: Node | null;
    /** `[[startLine, startCol], [endLine, endCol]]`, 1-based. */
    readonly sourcepos: [[number, number], [number, number]];
  }

  export class Parser {
    parse(input: string): Node;
  }
}
