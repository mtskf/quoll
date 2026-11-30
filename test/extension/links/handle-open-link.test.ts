import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Uri } from "vscode"; // vitest-aliased to test/extension/vscode-stub.ts (joinPath only)
import {
  type HandleOpenLinkDeps,
  handleOpenLink,
} from "../../../src/extension/links/handle-open-link.js";
import {
  type RealContainment,
  resolveRealContainment,
} from "../../../src/extension/links/real-containment.js";
import { isWithinDir } from "../../../src/extension/links/within-dir.js";
import {
  OPEN_LINK_CONTAINMENT_ONLY_REJECTIONS,
  OPEN_LINK_DOC_LAYOUT,
  OPEN_LINK_STRUCTURAL_MATRIX,
} from "../../fixtures/open-link-destinations.js";
import { makeUnitTempDir } from "../temp-root.js";

const makeUri = (path: string, scheme = "file") => ({ path, fsPath: path, scheme }) as Uri;

// documentUri = /ws/notes/doc.md ; workspace root = /ws — taken from the shared
// fixture, since every `hostRoutes` verdict in the matrix is stated against
// exactly this layout.
function makeDeps(overrides: Partial<HandleOpenLinkDeps> = {}) {
  const opened: string[] = [];
  const errors: string[] = [];
  const recordOpen = async (uri: Uri) => {
    opened.push(uri.path);
  };
  const deps: HandleOpenLinkDeps = {
    documentUri: makeUri(OPEN_LINK_DOC_LAYOUT.documentPath),
    joinPath: (base, ...segments) => Uri.joinPath(base, ...segments),
    workspaceFolderOf: (uri) =>
      uri.path.startsWith(`${OPEN_LINK_DOC_LAYOUT.workspaceRoot}/`)
        ? makeUri(OPEN_LINK_DOC_LAYOUT.workspaceRoot)
        : undefined,
    realContainment: async () => "inside",
    isDisposed: () => false,
    openWith: vi.fn(recordOpen),
    isRegularFile: vi.fn(async () => true),
    openDefault: vi.fn(recordOpen),
    showError: (m) => {
      errors.push(m);
    },
    ...overrides,
  };
  return { deps, opened, errors };
}

// The cross-boundary half of this suite. Every row below is asserted by the
// webview suite too (test/webview/cm-link-target.test.ts) off the SAME fixture,
// so `handleOpenLink`'s cascade cannot drift from the webview's
// `relativeWorkspaceTarget` copy without reddening both files. Read the fixture
// header for what the matrix does and does not claim.
describe("handleOpenLink — shared open-link structural matrix", () => {
  for (const { destination, hostRoutes, why } of OPEN_LINK_STRUCTURAL_MATRIX) {
    it(`${hostRoutes ? "routes" : "does not route"} — ${why}`, async () => {
      const { deps, opened, errors } = makeDeps();
      await handleOpenLink(destination, deps);
      // Whether it routed, not where to: the resolved path is host-only
      // information the shared fixture cannot carry, and is pinned below.
      expect(opened.length > 0).toBe(hostRoutes);
      // NO row in this matrix may toast, in either direction. Every structural
      // gate is mirrored webview-side, which withholds the pointer cursor and
      // never posts — so reaching one of these rejects at runtime means the two
      // copies drifted, which is a log line for a maintainer, not a message for
      // a user who never clicked anything. Asserting it here (rather than only
      // on the containment rows below) is what stops the containment toast from
      // being generalised to every drop arm.
      expect(errors).toEqual([]);
    });
  }
});

// These pass every structural gate. The webview classifies them as `workspace`
// and posts them,
// and are dropped here, on containment, because only the host owns document.uri
// and can resolve them. Pinned so it stays a documented split of responsibility
// rather than looking like the drift the matrix above exists to catch.
describe("handleOpenLink — containment rejects what the structural gates let through", () => {
  for (const { destination, why } of OPEN_LINK_CONTAINMENT_ONLY_REJECTIONS) {
    it(`drops a posted destination that escapes scope — ${why}`, async () => {
      const { deps, opened } = makeDeps();
      await handleOpenLink(destination, deps);
      expect(opened).toEqual([]);
    });

    // The webview already consumed the click. Only the host can explain why
    // containment refused the decoded or plain destination.
    it(`tells the user it refused, without naming the target — ${why}`, async () => {
      const { deps, errors } = makeDeps();
      await handleOpenLink(destination, deps);
      expect(errors).toEqual([
        "Quoll: that link points outside this workspace and the document's folder — it wasn't opened.",
      ]);
      // The destination is untrusted webview-supplied text: it stays out of the
      // toast (host chrome) and goes only to the sanitised log line.
      expect(errors[0]).not.toContain(destination);
    });
  }
});

describe("handleOpenLink", () => {
  it("opens a normalised .md spelling (./other.md/.) in Quoll after the file check", async () => {
    const { deps, opened } = makeDeps();
    await handleOpenLink("./other.md/.", deps);
    expect(deps.isRegularFile).toHaveBeenCalledTimes(1);
    expect(opened).toEqual(["/ws/notes/other.md"]);
    expect(deps.openWith).toHaveBeenCalledTimes(1);
    expect(deps.openDefault).not.toHaveBeenCalled();
  });

  it("opens neither editor for a normalised .md spelling that is not a regular file", async () => {
    // e.g. a directory named `folder.md`, or a target that does not exist.
    const { deps, opened, errors } = makeDeps({ isRegularFile: async () => false });
    await handleOpenLink("./folder.md/.", deps);
    expect(opened).toEqual([]);
    expect(errors).toEqual(["Quoll couldn't find an accessible file for this link."]);
  });

  it.each(["other.md", "other.MD"])("routes %s to Quoll without stat", async (name) => {
    const { deps, opened, errors } = makeDeps();
    await handleOpenLink(`./${name}`, deps);
    expect(opened).toEqual([`/ws/notes/${name}`]);
    expect(deps.openWith).toHaveBeenCalledTimes(1);
    expect(deps.isRegularFile).not.toHaveBeenCalled();
    expect(deps.openDefault).not.toHaveBeenCalled();
    expect(errors).toEqual([]);
  });

  it.each([
    ["foo.ts", "foo.ts"],
    ["foo.ts#L10", "foo.ts"],
    ["other.md.txt", "other.md.txt"],
  ])("routes %s to the default editor at %s", async (href, name) => {
    const { deps, errors } = makeDeps();
    const target = expect.objectContaining({ path: `/ws/notes/${name}` });
    await handleOpenLink(href, deps);
    expect(deps.isRegularFile).toHaveBeenCalledExactlyOnceWith(target);
    expect(deps.openDefault).toHaveBeenCalledExactlyOnceWith(target);
    expect(deps.openWith).not.toHaveBeenCalled();
    expect(errors).toEqual([]);
  });

  it.each(["missing.ts", "sub/", "sub"])("shows the unavailable toast for %s", async (href) => {
    const { deps, opened, errors } = makeDeps({ isRegularFile: async () => false });
    await handleOpenLink(href, deps);
    expect(opened).toEqual([]);
    expect(errors).toEqual(["Quoll couldn't find an accessible file for this link."]);
    expect(errors[0]).not.toContain(href);
  });

  it("never opens a non-.md target whose real path was only vouched for via an ancestor", async () => {
    // `missing` = the target did not exist at the realpath check. Even if a
    // later stat would succeed (the file appeared in between), its referent was
    // never containment-checked, so the default editor must not open it.
    const { deps, opened, errors } = makeDeps({ realContainment: async () => "missing" });
    await handleOpenLink("late.ts", deps);
    expect(deps.isRegularFile).not.toHaveBeenCalled();
    expect(deps.openDefault).not.toHaveBeenCalled();
    expect(opened).toEqual([]);
    expect(errors).toEqual(["Quoll couldn't find an accessible file for this link."]);
  });

  it("refuses an escaping non-.md target before stat", async () => {
    const { deps, opened, errors } = makeDeps();
    await handleOpenLink("../../etc/passwd", deps);
    expect(deps.isRegularFile).not.toHaveBeenCalled();
    expect(opened).toEqual([]);
    expect(errors).toEqual([expect.stringContaining("points outside")]);
  });

  it.each([true, false])("stays quiet when stat returns %s after disposal", async (available) => {
    let disposed = false;
    let finishStat!: (available: boolean) => void;
    let startStat!: () => void;
    const pending = new Promise<boolean>((resolve) => {
      finishStat = resolve;
    });
    const started = new Promise<void>((resolve) => {
      startStat = resolve;
    });
    const { deps, opened, errors } = makeDeps({
      isRegularFile: () => {
        startStat();
        return pending;
      },
      isDisposed: () => disposed,
    });

    const handling = handleOpenLink("foo.ts", deps);
    await started;
    disposed = true;
    finishStat(available);
    await handling;

    expect(opened).toEqual([]);
    expect(errors).toEqual([]);
  });

  it("shows the failure toast when openDefault rejects", async () => {
    const { deps, errors } = makeDeps({
      openDefault: async () => {
        throw new Error("open failed");
      },
    });
    await handleOpenLink("foo.ts", deps);
    expect(errors).toEqual([
      "Quoll: couldn't open the linked file. See the extension host log for details.",
    ]);
  });

  it("opens a parent-relative .md link that stays in the workspace", async () => {
    const { deps, opened } = makeDeps();
    await handleOpenLink("../sibling/other.md", deps);
    expect(opened).toEqual(["/ws/sibling/other.md"]);
  });

  it("strips a #fragment before resolving", async () => {
    const { deps, opened } = makeDeps();
    await handleOpenLink("./other.md#section", deps);
    expect(opened).toEqual(["/ws/notes/other.md"]);
  });

  it("falls back to the document directory when there is no workspace (single-file open)", async () => {
    const { deps, opened, errors } = makeDeps({ workspaceFolderOf: () => undefined });
    await handleOpenLink("./other.md", deps);
    expect(opened).toEqual(["/ws/notes/other.md"]);
    // ...and says NOTHING while doing it. The two containment conditions are an
    // AND: being outside the workspace is only half a refusal, because the
    // document's own directory is the other way to be in scope. Deriving the
    // toast from `!isInWorkspace` alone still OPENS the file, so no `opened`
    // assertion anywhere can catch it — the whole symptom is that every
    // legitimate click in single-file operation grows a false "it wasn't
    // opened" toast. This is the only test positioned to see that, since it is
    // the only success path with no workspace.
    expect(errors).toEqual([]);
  });

  it("rejects a parent escape when there is no workspace", async () => {
    const { deps, opened, errors } = makeDeps({ workspaceFolderOf: () => undefined });
    await handleOpenLink("../other.md", deps);
    expect(opened).toEqual([]);
    // Same refusal toast on the no-workspace arm: containment there is the
    // document's own directory, and the user is owed the same signal.
    expect(errors).toEqual([expect.stringContaining("points outside this workspace")]);
  });

  // The plain structural rejects — non-.md, absolute, backslash, scheme-bearing,
  // protocol-relative and fragment-only — now live in the shared matrix above,
  // which asserts the same "nothing opened" outcome AND holds the webview copy
  // of the cascade to it. Only what the fixture cannot express stays here: deps
  // overrides, resolved paths, and the failure toast.

  it("rejects a sibling dir that shares the doc-dir name as a prefix (no workspace)", async () => {
    // /ws/notes vs /ws/notes-evil must NOT match on a bare prefix — guards the
    // trailing-slash normalisation in isWithinDir (without it, startsWith would
    // wrongly accept the sibling).
    const { deps, opened, errors } = makeDeps({ workspaceFolderOf: () => undefined });
    await handleOpenLink("../notes-evil/secret.md", deps);
    expect(opened).toEqual([]);
    expect(errors).toEqual([expect.stringContaining("points outside this workspace")]);
  });

  it("decodes a percent-encoded space so my%20notes.md opens my notes.md", async () => {
    const { deps, opened } = makeDeps();
    await handleOpenLink("./my%20notes.md", deps);
    expect(opened).toEqual(["/ws/notes/my notes.md"]);
  });

  it("decodes a percent-encoded space inside a subdirectory segment", async () => {
    const { deps, opened } = makeDeps();
    await handleOpenLink("./sub%20dir/my%20notes.md", deps);
    expect(opened).toEqual(["/ws/notes/sub dir/my notes.md"]);
  });

  it("leaves a malformed percent-escape literal (no decode, still opens)", async () => {
    // decodeURIComponent throws on `%of`; we fall back to the raw form so a real
    // file literally named `50%off.md` still opens (no regression vs pre-fix).
    const { deps, opened } = makeDeps();
    await handleOpenLink("./50%off.md", deps);
    expect(opened).toEqual(["/ws/notes/50%off.md"]);
  });

  it("falls back to the raw form when a segment mixes a valid and invalid escape", async () => {
    // decodeURIComponent is all-or-nothing: %20 is NOT partially decoded when a
    // later %off is malformed. Whole-string raw fallback → literal-named target.
    const { deps, opened } = makeDeps();
    await handleOpenLink("./sub%20dir/50%off.md", deps);
    expect(opened).toEqual(["/ws/notes/sub%20dir/50%off.md"]);
  });

  it("shows the failure toast when openWith rejects asynchronously", async () => {
    const { deps, errors } = makeDeps({ openWith: () => Promise.reject(new Error("boom")) });
    await expect(handleOpenLink("./other.md", deps)).resolves.toBeUndefined();
    expect(errors).toEqual([expect.stringContaining("couldn't open the linked file")]);
  });

  it("shows the failure toast when openWith throws synchronously", async () => {
    const { deps, errors } = makeDeps({
      openWith: () => {
        throw new Error("sync boom");
      },
    });
    await handleOpenLink("./other.md", deps);
    expect(errors).toEqual([expect.stringContaining("couldn't open the linked file")]);
  });
});

describe("handleOpenLink — async containment", () => {
  it.each(["resolves", "rejects"])(
    "stays quiet when containment %s after disposal",
    async (outcome) => {
      let disposed = false;
      let settle!: () => void;
      const pending = new Promise<RealContainment>((resolve, reject) => {
        settle = () => {
          if (outcome === "resolves") {
            resolve("inside");
          } else {
            reject(new Error("containment failed"));
          }
        };
      });
      const realContainment = vi.fn(() => pending);
      const { deps, opened, errors } = makeDeps({ realContainment, isDisposed: () => disposed });

      const handling = handleOpenLink("./other.md", deps);
      expect(realContainment).toHaveBeenCalled();
      disposed = true;
      settle();

      await expect(handling).resolves.toBeUndefined();
      expect(opened).toEqual([]);
      expect(errors).toEqual([]);
    }
  );

  it("shows the failure toast when containment throws on a live panel", async () => {
    const { deps, opened, errors } = makeDeps({
      realContainment: () => {
        throw new Error("containment failed");
      },
    });

    await expect(handleOpenLink("./other.md", deps)).resolves.toBeUndefined();
    expect(opened).toEqual([]);
    expect(errors).toEqual([expect.stringContaining("couldn't open the linked file")]);
  });

  it("opens an in-scope non-file link without calling realContainment", async () => {
    const realContainment = vi.fn<HandleOpenLinkDeps["realContainment"]>();
    const { deps, opened, errors } = makeDeps({
      documentUri: makeUri(OPEN_LINK_DOC_LAYOUT.documentPath, "memfs"),
      workspaceFolderOf: () => undefined,
      realContainment,
    });

    await handleOpenLink("./other.md", deps);
    expect(opened).toEqual(["/ws/notes/other.md"]);
    expect(errors).toEqual([]);
    expect(realContainment).not.toHaveBeenCalled();
  });
});

describe("handleOpenLink — symlink containment", () => {
  let temp: ReturnType<typeof makeUnitTempDir>;
  let wsUri: Uri;
  let notes: string;

  beforeEach(() => {
    temp = makeUnitTempDir("open-link");
    const ws = path.join(temp.dir, "workspace");
    const outside = path.join(temp.dir, "outside");
    notes = path.join(ws, "notes");
    wsUri = makeUri(ws);
    fs.mkdirSync(notes, { recursive: true });
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "secret.md"), "# secret\n");
    fs.writeFileSync(path.join(notes, "doc.md"), "[x](./escape.md)\n");
    fs.writeFileSync(path.join(notes, "other.md"), "# Other\n");
    fs.writeFileSync(path.join(notes, "..notes.md"), "# Notes\n");
    fs.symlinkSync(path.join(outside, "secret.md"), path.join(notes, "escape.md"), "file");
    fs.symlinkSync(outside, path.join(notes, "linked-dir"), "dir");
    fs.symlinkSync("./renamed.md", path.join(notes, "old.md"), "file");
  });

  afterEach(() => temp?.dispose());

  function makeFileDeps(docDir = notes) {
    return makeDeps({
      documentUri: makeUri(path.join(docDir, "doc.md")),
      workspaceFolderOf: (uri) => (isWithinDir(uri, wsUri) ? wsUri : undefined),
      realContainment: resolveRealContainment,
    });
  }

  it("refuses a symlink escape out of the workspace", async () => {
    const { deps, opened, errors } = makeFileDeps();
    await handleOpenLink("./escape.md", deps);
    expect(opened).toEqual([]);
    expect(errors).toEqual([expect.stringContaining("points outside this workspace")]);
  });

  it.each([
    "./linked-dir/secret.md",
    "./linked-dir/absent.md",
    "./linked-dir/absent.png",
    "./old.md",
  ])("refuses %s with the out-of-scope toast", async (href) => {
    const { deps, opened, errors } = makeFileDeps();
    await handleOpenLink(href, deps);
    expect(deps.isRegularFile).not.toHaveBeenCalled();
    expect(opened).toEqual([]);
    expect(errors).toEqual([expect.stringContaining("points outside this workspace")]);
  });

  it.each(["other.md", "..notes.md", "new.md"])(
    "dispatches an in-scope link to %s",
    async (name) => {
      const { deps, opened, errors } = makeFileDeps();
      await handleOpenLink(`./${name}`, deps);
      expect(opened).toEqual([path.join(notes, name)]);
      expect(errors).toEqual([]);
    }
  );

  describe("symlinked document folder", () => {
    let vault: string;

    beforeEach(() => {
      const realVault = path.join(temp.dir, "outside2", "vault");
      vault = path.join(wsUri.fsPath, "vault");
      fs.mkdirSync(realVault, { recursive: true });
      fs.writeFileSync(path.join(realVault, "doc.md"), "[x](./other.md)\n");
      fs.writeFileSync(path.join(realVault, "other.md"), "# Other\n");
      fs.symlinkSync(
        path.join(temp.dir, "outside", "secret.md"),
        path.join(realVault, "out.md"),
        "file"
      );
      fs.symlinkSync(realVault, vault, "dir");
    });

    it("opens vault/other.md beside the document", async () => {
      const { deps, opened, errors } = makeFileDeps(vault);
      await handleOpenLink("./other.md", deps);
      expect(opened).toEqual([path.join(vault, "other.md")]);
      expect(errors).toEqual([]);
    });

    it("refuses vault/out.md when its real path is outside both roots", async () => {
      const { deps, opened, errors } = makeFileDeps(vault);
      await handleOpenLink("./out.md", deps);
      expect(opened).toEqual([]);
      expect(errors).toEqual([expect.stringContaining("points outside this workspace")]);
    });
  });
});
