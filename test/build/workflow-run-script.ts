export const indentOf = (line: string) => line.length - line.trimStart().length;

// The body of the step's `run: |` block scalar, dedented: every following line
// that is blank or indented deeper than the `run:` key.
export function runScript(block: string[], name: string): string {
  const start = block.findIndex((line) => line.trim() === "run: |");
  if (start === -1) {
    throw new Error(`no \`run: |\` block in step: ${name}`);
  }
  const keyIndent = indentOf(block[start]);
  const body: string[] = [];
  for (const line of block.slice(start + 1)) {
    if (line.trim() !== "" && indentOf(line) <= keyIndent) {
      break;
    }
    body.push(line);
  }
  while (body.length > 0 && body[body.length - 1].trim() === "") {
    body.pop();
  }
  const bodyIndent = Math.min(...body.filter((l) => l.trim() !== "").map(indentOf));
  const script = body.map((line) => line.slice(bodyIndent)).join("\n");
  if (script.trim() === "") {
    throw new Error(`empty \`run:\` block in step: ${name}`);
  }
  return `${script}\n`;
}
