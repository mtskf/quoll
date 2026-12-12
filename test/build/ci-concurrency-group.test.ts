// Pins the concurrency contract of ci.yml.
//
// By default GitHub keeps at most ONE pending run per concurrency group: when
// a newer run queues into a group that already has a pending one, the older
// pending run is cancelled — `cancel-in-progress: false` protects only the
// run that is already executing. So with one group for every push to main,
// three quick merges (A running, B pending, C arrives) silently cancel B and
// B's commit never gets a finished check, which breaks bisects and reverts.
//
// The contract therefore lives in the group key itself:
//  1. main: one group per commit, so a run for a different main commit can
//     never supersede a pending one (re-runs of the same SHA still share one).
//  2. PRs: one group per ref, so a new push to the same PR replaces the old run.
//
// The group expression is evaluated against sample `github` contexts and the
// rendered group identities are compared, rather than the text being matched.
// An equivalent key written in the supported expression subset (see
// `evaluateExpression`) passes; a key that merges main commits (e.g. plain
// `github.ref`) fails. A key that uses anything outside that subset, such as
// `format()`, makes the test throw: extend the evaluator rather than weaken it.
//
// Scope: this test pins the grouping SEMANTICS of a workflow that Actions
// accepts. It is not a workflow validator. A workflow Actions refuses to load
// (a malformed expression, a duplicate key, invalid YAML) starts no `build`
// run on its own PR, which is visible there and blocks the merge gate, so
// catching those is Actions' job, not this test's. The reader below fails
// closed on shapes it does not model, so that it never reads a different group
// key than GitHub would, but it makes no claim to reject every invalid workflow.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const workflowPath = ".github/workflows/ci.yml";
const raw = readFileSync(fileURLToPath(new URL(`../../${workflowPath}`, import.meta.url)), "utf8");

// Read the `group:` value inside the top-level `concurrency:` block.
//
// This is deliberately NOT a YAML parser. It accepts one narrow line shape and
// throws on everything else (fail closed), so no YAML subtlety (scalar styles,
// indicators, comments, Unicode whitespace, continuation lines) can make the
// test evaluate a different string than GitHub does. The accepted shape:
//   - `concurrency:` at column 0, and inside it exactly one `group:` line
//   - indented with ASCII spaces, then `group:`, one ASCII space, the value
//   - the value starts with an ASCII letter or digit, contains only printable
//     ASCII except `#` and `:`, and does not end in a space
//   - the only other non-comment line allowed in the block is at most one
//     one-line `cancel-in-progress:` at the same indent whose value is `true`,
//     `false` or one complete `${{ … }}` (no other or duplicate
//     keys, no quoted keys, no continuation lines)
// A valid but unusual spelling (a trailing comment, a quoted value, a leading
// `-`) also throws. Rewrite the key in the accepted shape or extend this
// reader; never loosen it into guessing.
const GROUP_LINE = /^( +)group: ([A-Za-z0-9][ -~]*)$/;
// The cancellation value must be a boolean literal or one complete `${{ … }}`.
const CANCEL_LINE = /^( +)cancel-in-progress: (true|false|\$\{\{[ -z|~]*\}\})$/;

function concurrencyGroup(yaml: string): string {
  // Split on CRLF too: a `core.autocrlf=true` checkout gives the workflow CRLF
  // line endings, and those are the same YAML.
  const lines = yaml.split(/\r?\n/);
  const headers = lines.flatMap((line, i) => (/^concurrency\s*:/.test(line) ? [i] : []));
  if (headers.length !== 1 || lines[headers[0]] !== "concurrency:") {
    throw new Error(`expected exactly one top-level concurrency: header in ${workflowPath}`);
  }
  const start = headers[0];
  const rest = lines.slice(start + 1);
  // A column-0 comment does not end the mapping in YAML, so it must not end the
  // scan either; the first column-0 non-comment line does.
  const end = rest.findIndex((line) => /^[^\s#]/.test(line));
  const block = end === -1 ? rest : rest.slice(0, end);
  // Validate the whole mapping, not just the line that looks like `group:`: a
  // quoted key or a block scalar elsewhere in the block could otherwise hide a
  // `group:`-looking line inside another value.
  const content = block.filter((line) => line.trim() !== "" && !/^ *#/.test(line));
  const groupValues: string[] = [];
  let cancelLines = 0;
  const indents = new Set<number>();
  for (const line of content) {
    const group = GROUP_LINE.exec(line);
    const other = CANCEL_LINE.exec(line);
    if (group !== null) {
      const value = group[2];
      if (/[#:]/.test(value) || value.endsWith(" ")) {
        throw new Error(`concurrency.group is outside the accepted shape: ${line}`);
      }
      groupValues.push(value);
      indents.add(group[1].length);
    } else if (other !== null) {
      cancelLines++;
      indents.add(other[1].length);
    } else if (indents.size === 1 && /^ */.exec(line)?.[0].length !== [...indents][0]) {
      throw new Error(`concurrency.group must be a single line: ${line}`);
    } else {
      throw new Error(`concurrency.group is outside the accepted shape: ${line}`);
    }
  }
  if (indents.size > 1) {
    throw new Error(`concurrency keys must share one indent in ${workflowPath}`);
  }
  if (cancelLines > 1) {
    throw new Error(`expected at most one concurrency.cancel-in-progress line in ${workflowPath}`);
  }
  if (groupValues.length !== 1) {
    throw new Error(`expected exactly one concurrency.group line in ${workflowPath}`);
  }
  return groupValues[0];
}

interface GithubContext {
  ref: string;
  sha: string;
}

// Evaluate a group template the way Actions would, for the subset of the
// expression language a group key needs: string literals, `github.ref` /
// `github.sha`, `==` / `!=`, `&&` / `||` (which return an operand, not a
// boolean) and parentheses. Anything else throws instead of being misread.
type Value = string | boolean;

function evaluateExpression(expr: string, github: GithubContext): Value {
  const tokens = expr.match(/'[^']*'|[A-Za-z_][\w.]*|==|!=|&&|\|\||[()]|\S/g) ?? [];
  let pos = 0;
  const peek = (): string | undefined => tokens[pos];
  const next = (): string => {
    const token = tokens[pos++];
    if (token === undefined) {
      throw new Error(`unexpected end of concurrency group expression: ${expr}`);
    }
    return token;
  };
  const truthy = (value: Value): boolean => value !== "" && value !== false;

  const primary = (): Value => {
    const token = next();
    if (token === "(") {
      const value = or();
      if (next() !== ")") {
        throw new Error(`unbalanced parentheses in: ${expr}`);
      }
      return value;
    }
    if (/^'[^']*'$/.test(token)) {
      return token.slice(1, -1);
    }
    if (token === "github.ref") {
      return github.ref;
    }
    if (token === "github.sha") {
      return github.sha;
    }
    throw new Error(`unsupported token in concurrency group expression: ${token}`);
  };
  const comparison = (): Value => {
    const left = primary();
    const op = peek();
    if (op === "==" || op === "!=") {
      pos++;
      const right = primary();
      // Actions coerces mixed-type operands to numbers (so `true == '1'`);
      // this evaluator does not model that, so it refuses mixed types.
      if (typeof left !== typeof right) {
        throw new Error(`mixed-type comparison is not supported in: ${expr}`);
      }
      // Actions compares strings case-insensitively.
      const equal =
        typeof left === "string" && typeof right === "string"
          ? left.toLowerCase() === right.toLowerCase()
          : left === right;
      return op === "==" ? equal : !equal;
    }
    return left;
  };
  const and = (): Value => {
    let value = comparison();
    while (peek() === "&&") {
      pos++;
      const right = comparison();
      value = truthy(value) ? right : value;
    }
    return value;
  };
  const or = (): Value => {
    let value = and();
    while (peek() === "||") {
      pos++;
      const right = and();
      value = truthy(value) ? value : right;
    }
    return value;
  };

  const value = or();
  if (pos !== tokens.length) {
    throw new Error(`trailing tokens in concurrency group expression: ${expr}`);
  }
  return value;
}

// Returns the group's identity, not its display string: Actions matches
// concurrency group names case-insensitively, so two keys that differ only in
// case are the same group and must compare equal here.
function evaluateGroup(template: string, github: GithubContext): string {
  // Fail closed on anything but literal key text and complete `${{ … }}`
  // expressions: an unclosed `${{` is a parse error in Actions, but a plain
  // regex replace would carry it through as identical literal text.
  if (!/^[A-Za-z0-9_./-]*$/.test(template.replace(/\$\{\{.*?\}\}/g, ""))) {
    throw new Error(`group template has text outside complete expressions: ${template}`);
  }
  return template
    .replace(/\$\{\{(.*?)\}\}/g, (_match, expr: string) => String(evaluateExpression(expr, github)))
    .toLowerCase();
}

const MAIN = "refs/heads/main";
const PR = "refs/pull/42/merge";

describe("ci.yml concurrency group", () => {
  const group = concurrencyGroup(raw);

  it("gives every main commit its own group, so a later commit cannot supersede a pending run", () => {
    const a = evaluateGroup(group, { ref: MAIN, sha: "a".repeat(40) });
    const b = evaluateGroup(group, { ref: MAIN, sha: "b".repeat(40) });
    expect(a).not.toBe(b);
  });

  it("puts every update of the same PR ref in one group, so a new push replaces the old run", () => {
    const first = evaluateGroup(group, { ref: PR, sha: "a".repeat(40) });
    const second = evaluateGroup(group, { ref: PR, sha: "b".repeat(40) });
    expect(first).toBe(second);
  });

  it("keeps different PR refs and main in separate groups", () => {
    const pr = evaluateGroup(group, { ref: PR, sha: "a".repeat(40) });
    const otherPr = evaluateGroup(group, { ref: "refs/pull/43/merge", sha: "a".repeat(40) });
    const main = evaluateGroup(group, { ref: MAIN, sha: "a".repeat(40) });
    expect(new Set([pr, otherPr, main]).size).toBe(3);
  });
});

describe("ci.yml concurrency group test helpers", () => {
  // Builds a `${{ … }}` expression without tripping noTemplateCurlyInString.
  const expr = (body: string): string => `\${{ ${body} }}`;
  const workflow = (group: string): string =>
    `concurrency:\n${group}\n  cancel-in-progress: true\n`;

  it("returns a value in the accepted shape verbatim", () => {
    const key = `ci-${expr("github.ref == 'refs/heads/main' && github.sha || github.ref")}`;
    expect(concurrencyGroup(workflow(`  group: ${key}`))).toBe(key);
  });

  it("reads the same group from LF and CRLF checkouts", () => {
    const lf = `${workflow(`  group: ci-${expr("github.ref")}`)}\njobs: {}\n`;
    expect(concurrencyGroup(lf.replaceAll("\n", "\r\n"))).toBe(concurrencyGroup(lf));
  });

  it("rejects a group value continued on the next line", () => {
    const yaml = workflow(`  group: ci-${expr("github.ref")}\n    -${expr("github.sha")}`);
    expect(() => concurrencyGroup(yaml)).toThrow(/single line/);
  });

  it("fails closed on every line outside the accepted shape", () => {
    const key = `ci-${expr("github.ref")}`;
    for (const line of [
      `  group: >-`,
      `  group: |`,
      `  group: '${key}'`,
      `  group: "${key}"`,
      `  group: ["${key}"]`,
      `  group: { k: ${key} }`,
      `  group: &anchor ${key}`,
      `  group: !!str ${key}`,
      `  group: - ${key}`,
      `  group: -${key}`,
      `  group: :${key}`,
      `  group: k: ${key}`,
      `  group: ${key}:`,
      `  group: ${key} # comment`,
      `  group: ${key} `,
      `  group: ${key}\u00a0`,
      `  group: ${key}\u00a0#${expr("github.sha")}`,
      `  group:${key}`,
      `  group:  ${key}`,
      `\tgroup: ${key}`,
      `  group: ci-\r${expr("github.ref")}`,
      `  group:`,
    ]) {
      expect(() => concurrencyGroup(workflow(line)), JSON.stringify(line)).toThrow(
        /accepted shape/
      );
    }
  });

  it("rejects a group-looking line hidden inside another key's block scalar", () => {
    const key = `ci-${expr("github.ref")}`;
    const yaml = `concurrency:\n  "group": >-\n    ci-${expr("github.sha")}\n  group: ${key}\n`;
    expect(() => concurrencyGroup(yaml)).toThrow(/accepted shape|single line/);
  });

  it("keeps scanning the mapping past a column-0 comment", () => {
    const key = `ci-${expr("github.ref")}`;
    const yaml = `concurrency:\n  group: ${key}\n# PR cancellation\n  "group": ci-${expr("github.sha")}\n  cancel-in-progress: true\n`;
    expect(() => concurrencyGroup(yaml)).toThrow(/accepted shape/);
  });

  it("rejects an unclosed expression after a complete one", () => {
    const group = `ci-${expr("github.ref")}-\${{ github.sha`;
    expect(() => evaluateGroup(group, { ref: MAIN, sha: "a".repeat(40) })).toThrow(
      /outside complete expressions/
    );
  });

  it("rejects a cancel-in-progress value that is not a boolean or one complete expression", () => {
    const key = `ci-${expr("github.ref")}`;
    for (const value of [`\${{ github.ref != 'refs/heads/main'`, "yes", `${expr("true")} x`]) {
      const yaml = `concurrency:\n  group: ${key}\n  cancel-in-progress: ${value}\n`;
      expect(() => concurrencyGroup(yaml), value).toThrow(/accepted shape/);
    }
  });

  it("rejects a duplicate cancel-in-progress line", () => {
    const key = `ci-${expr("github.ref")}`;
    const yaml = `concurrency:\n  group: ${key}\n  cancel-in-progress: false\n  cancel-in-progress: true\n`;
    expect(() => concurrencyGroup(yaml)).toThrow(/at most one/);
  });

  it("rejects a second top-level concurrency block", () => {
    const key = `ci-${expr("github.ref")}`;
    const yaml = `${workflow(`  group: ${key}`)}jobs: {}\nconcurrency:\n  group: other\n`;
    expect(() => concurrencyGroup(yaml)).toThrow(/exactly one top-level/);
  });

  it("rejects entries at different indents", () => {
    const key = `ci-${expr("github.ref")}`;
    const yaml = `concurrency:\n  group: ${key}\n    cancel-in-progress: true\n`;
    expect(() => concurrencyGroup(yaml)).toThrow(/share one indent/);
  });

  it("rejects a second group line", () => {
    const key = `ci-${expr("github.ref")}`;
    expect(() => concurrencyGroup(workflow(`  group: ${key}\n  group: ${key}`))).toThrow(
      /exactly one/
    );
  });

  it("refuses mixed-type comparisons instead of misjudging Actions' number coercion", () => {
    const group = `ci-${expr("(github.ref == 'refs/heads/main') == '1' && 'main' || github.sha")}`;
    expect(() => evaluateGroup(group, { ref: MAIN, sha: "a".repeat(40) })).toThrow(
      /mixed-type comparison/
    );
  });

  it("compares strings case-insensitively in both == and !=, as Actions does", () => {
    const ctx = { ref: MAIN, sha: "a".repeat(40) };
    expect(evaluateGroup(expr("github.ref == 'REFS/HEADS/MAIN'"), ctx)).toBe("true");
    expect(evaluateGroup(expr("github.ref != 'REFS/HEADS/MAIN'"), ctx)).toBe("false");
  });

  it("lets a differently cased guard decide the group the way Actions would", () => {
    const group = `ci-${expr("github.ref != 'refs/heads/Main' && github.ref == 'refs/heads/main' && github.sha || github.ref")}`;
    const a = evaluateGroup(group, { ref: MAIN, sha: "a".repeat(40) });
    const b = evaluateGroup(group, { ref: MAIN, sha: "b".repeat(40) });
    expect(a).toBe(b);
  });

  it("treats group names that differ only in case as the same group, as Actions does", () => {
    const group = `ci-${expr(`github.sha == '${"a".repeat(40)}' && 'Main' || 'main'`)}`;
    const a = evaluateGroup(group, { ref: MAIN, sha: "a".repeat(40) });
    const b = evaluateGroup(group, { ref: MAIN, sha: "b".repeat(40) });
    expect(a).toBe(b);
  });
});
