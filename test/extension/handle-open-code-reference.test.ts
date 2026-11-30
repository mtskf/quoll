import { describe, expect, it, vi } from "vitest";
import { handleOpenCodeReference } from "../../src/extension/links/handle-open-code-reference.js";

function uri(path: string) {
  return { scheme: "file", authority: "", path } as never;
}
const joinPath = (base: { path: string }, ...segs: string[]) => {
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
  return uri(`/${parts.join("/")}`);
};
function makeDeps(over: Record<string, unknown> = {}) {
  const revealInTextEditor = vi.fn().mockResolvedValue(undefined);
  const showError = vi.fn();
  const deps = {
    documentUri: uri("/ws/docs/notes.md"),
    workspaceFolderUris: [uri("/ws")],
    joinPath,
    pathExists: vi.fn().mockResolvedValue(true),
    revealInTextEditor,
    showError,
    ...over,
  };
  return { deps, revealInTextEditor, showError };
}

const UNAVAILABLE = "Quoll couldn't find an accessible file for this reference.";

describe("handleOpenCodeReference", () => {
  it("opens an existing workspace-root file at line/col", async () => {
    const { deps, revealInTextEditor, showError } = makeDeps();
    await handleOpenCodeReference({ path: "src/foo.ts", line: 42, col: 7 }, deps as never);
    expect(showError).not.toHaveBeenCalled();
    const [target, line, col] = revealInTextEditor.mock.calls[0];
    expect((target as { path: string }).path).toBe("/ws/src/foo.ts");
    expect(line).toBe(42);
    expect(col).toBe(7);
  });
  // Every failed lookup shows the SAME path-free message: a missing file and an
  // existing-but-escaping one (lexical escape, or a symlink pathExists rejects
  // after realpath) must be indistinguishable, and the untrusted path is never
  // echoed into host chrome.
  it.each([
    ["a missing file (or an escaping symlink: pathExists false)", "src/missing.ts", false],
    ["a lexical escape from every root", "../../etc/passwd", true],
  ])("shows the one path-free notification for %s", async (_label, path, exists) => {
    const { deps, revealInTextEditor, showError } = makeDeps({
      pathExists: vi.fn().mockResolvedValue(exists),
    });
    await handleOpenCodeReference({ path }, deps as never);
    expect(revealInTextEditor).not.toHaveBeenCalled();
    expect(showError.mock.calls).toEqual([[UNAVAILABLE]]);
  });
  it("falls back to a later root when the first candidate is rejected (escaping symlink)", async () => {
    const exists = vi
      .fn()
      .mockImplementation((_t: unknown, root: { path: string }) =>
        Promise.resolve(root.path === "/ws2")
      );
    const { deps, revealInTextEditor, showError } = makeDeps({
      workspaceFolderUris: [uri("/ws"), uri("/ws2")],
      pathExists: exists,
    });
    await handleOpenCodeReference({ path: "src/foo.ts", line: 3 }, deps as never);
    expect((revealInTextEditor.mock.calls[0][0] as { path: string }).path).toBe("/ws2/src/foo.ts");
    expect(showError).not.toHaveBeenCalled();
  });
  it("declines a .md target (open-link's domain)", async () => {
    const { deps, revealInTextEditor } = makeDeps();
    await handleOpenCodeReference({ path: "other.md" }, deps as never);
    expect(revealInTextEditor).not.toHaveBeenCalled();
  });
  it("tries each workspace folder, opens the first that exists", async () => {
    const exists = vi
      .fn()
      .mockImplementation((u: { path: string }) => Promise.resolve(u.path === "/ws2/src/foo.ts"));
    const { deps, revealInTextEditor } = makeDeps({
      workspaceFolderUris: [uri("/ws"), uri("/ws2")],
      pathExists: exists,
    });
    await handleOpenCodeReference({ path: "src/foo.ts" }, deps as never);
    expect((revealInTextEditor.mock.calls[0][0] as { path: string }).path).toBe("/ws2/src/foo.ts");
  });
  it("surfaces a failure toast when reveal throws", async () => {
    const { deps, showError } = makeDeps({
      revealInTextEditor: vi.fn().mockRejectedValue(new Error("boom")),
    });
    await handleOpenCodeReference({ path: "src/foo.ts", line: 1 }, deps as never);
    expect(showError).toHaveBeenCalledTimes(1);
  });
  it("captures a synchronous joinPath throw as a failure toast (no unhandled rejection)", async () => {
    const { deps, showError } = makeDeps({
      joinPath: () => {
        throw new Error("bad uri");
      },
    });
    await handleOpenCodeReference({ path: "src/foo.ts" }, deps as never);
    expect(showError).toHaveBeenCalledTimes(1);
  });
});
