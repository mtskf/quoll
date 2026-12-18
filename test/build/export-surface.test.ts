// Export-surface gate: every runtime export of a src module is either imported
// by another src module, or imported only by tests and marked as such.
//
// Why a self-written gate and not knip: Biome (2.6) has no cross-module
// unused-export rule, and knip would be a new dependency for one check that
// the TypeScript checker already answers (decision recorded in LEARNING.md
// "Export-surface gate", 2026-12-18).
//
// The rules, per runtime (value) export of a non-entry src module:
//   - imported by another src module         → must NOT carry the marker
//   - imported only by tests                 → must carry the marker
//   - imported by nothing                    → fail: drop the `export`
// The marker is a leading comment on the exporting statement containing
// `Exported for tests` (a line comment between a JSDoc and the declaration is
// fine). Type-only exports are out of scope: a type named in an exported
// signature is a deliberate convenience and costs nothing at runtime.
//
// "Imported" means any identifier in another file that resolves (through
// aliases) to the exported symbol, so namespace access and re-exports count.
import { readdirSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/** esbuild entry points: their exports are consumed by VS Code or the E2E
 *  harness bundle, not by an import this gate can see. */
const ENTRY_FILES = new Set([
  "src/extension/extension.ts",
  "src/extension/test-harness.ts",
  "src/webview/index.ts",
]);

const MARKER = "Exported for tests";

const listTs = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      return entry.name === "node_modules" ? [] : listTs(path);
    }
    return /\.tsx?$/.test(entry.name) && !entry.name.endsWith(".d.ts") ? [path] : [];
  });

type ExportUse = { key: string; src: boolean; test: boolean; marked: boolean };

function censusExports(): ExportUse[] {
  const files = [...listTs(join(REPO_ROOT, "src")), ...listTs(join(REPO_ROOT, "test"))];
  const program = ts.createProgram(files, {
    noEmit: true,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    target: ts.ScriptTarget.ES2022,
    skipLibCheck: true,
    types: [],
    resolveJsonModule: true,
  });
  const checker = program.getTypeChecker();
  const rel = (fileName: string) => relative(REPO_ROOT, fileName).split("\\").join("/");
  const resolveAlias = (symbol: ts.Symbol) =>
    symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;

  const uses = new Map<ts.Symbol, ExportUse & { file: string }>();
  for (const sf of program.getSourceFiles()) {
    const file = rel(sf.fileName);
    if (!file.startsWith("src/") || ENTRY_FILES.has(file)) {
      continue;
    }
    const moduleSymbol = checker.getSymbolAtLocation(sf);
    if (!moduleSymbol) {
      continue;
    }
    for (const exported of checker.getExportsOfModule(moduleSymbol)) {
      const target = resolveAlias(exported);
      const decl = target.declarations?.[0];
      // Re-exports are attributed to the declaring module; type-only exports
      // are out of scope (see header).
      if (!decl || decl.getSourceFile() !== sf || !(target.flags & ts.SymbolFlags.Value)) {
        continue;
      }
      let statement: ts.Node = decl;
      while (statement.parent && !ts.isSourceFile(statement.parent)) {
        statement = statement.parent;
      }
      const text = sf.getFullText();
      const marked = (ts.getLeadingCommentRanges(text, statement.getFullStart()) ?? []).some(
        (range) => text.slice(range.pos, range.end).includes(MARKER)
      );
      uses.set(target, { key: `${file}::${exported.name}`, file, src: false, test: false, marked });
    }
  }

  for (const sf of program.getSourceFiles()) {
    const file = rel(sf.fileName);
    if (sf.isDeclarationFile || !(file.startsWith("src/") || file.startsWith("test/"))) {
      continue;
    }
    const visit = (node: ts.Node): void => {
      if (ts.isIdentifier(node)) {
        const symbol = checker.getSymbolAtLocation(node);
        const use = symbol && uses.get(resolveAlias(symbol));
        if (use && use.file !== file) {
          if (file.startsWith("src/")) {
            use.src = true;
          } else {
            use.test = true;
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return [...uses.values()].map(({ key, src, test, marked }) => ({ key, src, test, marked }));
}

describe("export surface", () => {
  const census = censusExports();

  it("sees the repo (non-vacuous)", () => {
    expect(census.length).toBeGreaterThan(300);
    expect(census.some((u) => u.src && !u.marked)).toBe(true);
    expect(census.some((u) => !u.src && u.test && u.marked)).toBe(true);
  });

  it("has no runtime export that nothing imports (drop the `export`)", () => {
    expect(census.filter((u) => !u.src && !u.test).map((u) => u.key)).toEqual([]);
  });

  it(`marks every test-only runtime export with a "${MARKER}" comment`, () => {
    expect(census.filter((u) => !u.src && u.test && !u.marked).map((u) => u.key)).toEqual([]);
  });

  it(`carries no stale "${MARKER}" marker on an export src imports`, () => {
    expect(census.filter((u) => u.src && u.marked).map((u) => u.key)).toEqual([]);
  });
});
