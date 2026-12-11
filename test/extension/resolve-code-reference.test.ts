import { describe, expect, it } from "vitest";
import { resolveCodeReferenceCandidates } from "../../src/extension/links/resolve-code-reference.js";

function uri(path: string) {
  return { scheme: "file", authority: "", path } as never;
}
const joinPath = (base: { scheme: string; authority: string; path: string }, ...segs: string[]) => {
  const parts = base.path.split("/").filter(Boolean);
  for (const seg of segs.flatMap((s) => s.split("/"))) {
    if (seg === "" || seg === ".") {
      continue;
    }
    if (seg === "..") {
      parts.pop();
    } else {
      parts.push(seg);
    }
  }
  return { scheme: base.scheme, authority: base.authority, path: `/${parts.join("/")}` } as never;
};
const deps = (over = {}) => ({
  documentUri: uri("/ws/docs/notes.md"),
  workspaceFolderUris: [uri("/ws")],
  joinPath,
  ...over,
});

describe("resolveCodeReferenceCandidates", () => {
  it("does not treat a same-path folder on another scheme as containing the doc", () => {
    const remote = { scheme: "vscode-remote", authority: "h", path: "/ws" } as never;
    expect(
      resolveCodeReferenceCandidates(
        "src/foo.ts",
        deps({ workspaceFolderUris: [remote] }) as never
      ).map(({ target: { scheme, authority, path } }) => ({ scheme, authority, path }))
    ).toEqual([
      { scheme: "file", authority: "", path: "/ws/docs/src/foo.ts" },
      { scheme: "vscode-remote", authority: "h", path: "/ws/src/foo.ts" },
    ]);
  });
  it("resolves against the workspace root (not the doc dir)", () => {
    expect(
      resolveCodeReferenceCandidates("src/foo.ts", deps() as never).map((c) => c.target.path)
    ).toEqual(["/ws/src/foo.ts"]);
  });
  it("returns one candidate per workspace folder", () => {
    expect(
      resolveCodeReferenceCandidates(
        "src/foo.ts",
        deps({ workspaceFolderUris: [uri("/ws"), uri("/ws2")] }) as never
      ).map((c) => c.target.path)
    ).toEqual(["/ws/src/foo.ts", "/ws2/src/foo.ts"]);
  });
  it("orders the doc's own workspace folder first in a multi-root workspace", () => {
    const candidates = resolveCodeReferenceCandidates(
      "src/foo.ts",
      deps({
        documentUri: uri("/ws2/docs/notes.md"),
        workspaceFolderUris: [uri("/ws"), uri("/ws2")],
      }) as never
    ).map((c) => c.target.path);
    expect(candidates[0]).toBe("/ws2/src/foo.ts");
    expect(candidates).toEqual(["/ws2/src/foo.ts", "/ws/src/foo.ts"]);
  });
  it("orders the most-specific nested root first when a parent root also contains the doc", () => {
    const candidates = resolveCodeReferenceCandidates(
      "src/foo.ts",
      deps({
        documentUri: uri("/repo/packages/a/docs/notes.md"),
        // Parent root listed first, nested root second — both contain the doc.
        workspaceFolderUris: [uri("/repo"), uri("/repo/packages/a")],
      }) as never
    ).map((c) => c.target.path);
    expect(candidates[0]).toBe("/repo/packages/a/src/foo.ts");
    expect(candidates).toEqual(["/repo/packages/a/src/foo.ts", "/repo/src/foo.ts"]);
  });
  it("resolves against the doc's own dir first when the doc is outside every workspace folder", () => {
    const candidates = resolveCodeReferenceCandidates(
      "src/foo.ts",
      deps({
        documentUri: uri("/outside/docs/notes.md"),
        workspaceFolderUris: [uri("/ws"), uri("/ws2")],
      }) as never
    ).map((c) => c.target.path);
    // The doc-adjacent file must win over an unrelated workspace root.
    expect(candidates[0]).toBe("/outside/docs/src/foo.ts");
    expect(candidates).toEqual(["/outside/docs/src/foo.ts", "/ws/src/foo.ts", "/ws2/src/foo.ts"]);
  });
  it("falls back to the doc dir when no workspace is open", () => {
    expect(
      resolveCodeReferenceCandidates("src/foo.ts", deps({ workspaceFolderUris: [] }) as never).map(
        (c) => c.target.path
      )
    ).toEqual(["/ws/docs/src/foo.ts"]);
  });
  it("drops a traversal that escapes every base", () => {
    expect(resolveCodeReferenceCandidates("../../etc/passwd", deps() as never)).toEqual([]);
  });
  it("still drops a traversal that escapes the doc's own dir when the doc is outside every workspace folder", () => {
    expect(
      resolveCodeReferenceCandidates(
        "../../etc/passwd",
        deps({
          documentUri: uri("/outside/docs/notes.md"),
          workspaceFolderUris: [uri("/ws"), uri("/ws2")],
        }) as never
      )
    ).toEqual([]);
  });
  it("rejects scheme / absolute / backslash / .md", () => {
    expect(resolveCodeReferenceCandidates("http://x/y", deps() as never)).toEqual([]);
    expect(resolveCodeReferenceCandidates("/etc/passwd", deps() as never)).toEqual([]);
    expect(resolveCodeReferenceCandidates("a\\b", deps() as never)).toEqual([]);
    expect(resolveCodeReferenceCandidates("Other.MD", deps() as never)).toEqual([]);
  });
  it("rejects protocol-relative, control bytes, empty (isAllowedUrl)", () => {
    expect(resolveCodeReferenceCandidates("//evil/x", deps() as never)).toEqual([]);
    expect(resolveCodeReferenceCandidates("a/\u0001b", deps() as never)).toEqual([]);
    expect(resolveCodeReferenceCandidates("", deps() as never)).toEqual([]);
  });
});
