import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { commands, TabInputText, window, workspace } from "vscode";
import { QuollEditorPanel } from "../../../src/extension/session/quoll-editor-panel.js";
import { PROTOCOL_VERSION } from "../../../src/shared/protocol.js";
import { fireTabChange, fireTextDocumentChange } from "../vscode-stub.js";

// Paths and error text reach a notification from outside Quoll. Each case drives
// one panel route with link text in both and reads what the window API was given.

const compare = vi.hoisted(() => ({ fails: false }));

vi.mock("../../../src/shared/text-equality.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../../src/shared/text-equality.js")>();
  return {
    ...real,
    sameTextIgnoringEol: (a: string, b: string) => {
      if (compare.fails) {
        throw new Error("compare failed");
      }
      return real.sameTextIgnoringEol(a, b);
    },
  };
});

vi.mock("vscode", async (importOriginal) => {
  const stub = await importOriginal<typeof import("../vscode-stub.js")>();
  const event = () => ({ dispose() {} });
  return {
    ...stub,
    StatusBarAlignment: { Right: 2 },
    Disposable: {
      from: (...items: Array<{ dispose(): void }>) => ({
        dispose: () => {
          for (const item of items) {
            item.dispose();
          }
        },
      }),
    },
    window: { ...stub.window, activeColorTheme: { kind: 1 }, onDidChangeActiveColorTheme: event },
    workspace: { ...stub.workspace, onWillSaveTextDocument: event },
  };
});

const LINK = "[x](command:y)";
const SHOWN = " x (command:y)";
const URI = "file:///notes.md";
const linkError = () => new Error(LINK);

function setup() {
  let inbound!: (message: unknown) => void;
  let dispose!: () => void;
  let fsChange: (uri: unknown) => void = () => {};
  vi.spyOn(workspace, "createFileSystemWatcher").mockReturnValue({
    onDidChange: (cb: typeof fsChange) => {
      fsChange = cb;
      return { dispose() {} };
    },
    onDidCreate: () => ({ dispose() {} }),
    dispose() {},
  } as never);
  const uri = {
    scheme: "file",
    path: `/${LINK}.md`,
    fsPath: `/${LINK}.md`,
    toString: () => URI,
  };
  let text = "typed";
  const document = {
    uri,
    version: 1,
    eol: 1,
    languageId: "markdown",
    isDirty: true,
    lineCount: 1,
    getText: () => text,
    positionAt: (offset: number) => ({ line: 0, character: offset }),
    save: vi.fn(),
  };
  const panel = {
    active: true,
    visible: true,
    reveal() {},
    webview: {
      postMessage: () => Promise.resolve(true),
      onDidReceiveMessage: (cb: typeof inbound) => {
        inbound = cb;
        return { dispose() {} };
      },
    },
    onDidChangeViewState: () => ({ dispose() {} }),
    onDidDispose: (cb: () => void) => {
      dispose = cb;
    },
  };
  const harness = {
    buildWebviewHtmlOverride: () => "",
    newStatusBarItem: () => ({ show() {}, hide() {}, dispose() {} }),
    openUntitledOverride: () => Promise.reject(linkError()),
    recordEvent() {},
    recordInbound() {},
    setActivePanel() {},
    recordError() {},
  };
  new QuollEditorPanel(
    {
      extensionUri: { path: "/extension" },
      subscriptions: [],
      workspaceState: { get: () => undefined, update: () => Promise.resolve() },
    } as never,
    harness as never
  ).resolveCustomTextEditor(document as never, panel as never, {} as never);
  const send = (message: object) => inbound({ protocol: PROTOCOL_VERSION, ...message });
  send({ type: "ready" });
  return {
    dispose: () => dispose(),
    send,
    edit: () => send({ type: "edit", content: "typed more", baseDocVersion: 1, editId: 1 }),
    fsChange: () => fsChange(uri),
    /** The document goes back to what the disk holds, as "Don't Save" does it. */
    revert: () => {
      text = "on disk";
      document.isDirty = false;
      document.version += 1;
      fireTextDocumentChange(document);
    },
  };
}

type Session = ReturnType<typeof setup>;

const nextTurn = globalThis.setImmediate; // before the fake timers

/** The host session throws the cause again once it has recovered, so the test
 *  expects that one unhandled rejection in place of Vitest's own check. */
function expectRejection(message: string): void {
  const own = process.listeners("unhandledRejection");
  const seen: unknown[] = [];
  process.removeAllListeners("unhandledRejection");
  process.on("unhandledRejection", (err) => seen.push(err));
  onTestFinished(async () => {
    await new Promise((resolve) => nextTurn(resolve));
    process.removeAllListeners("unhandledRejection");
    for (const listener of own) {
      process.on("unhandledRejection", listener);
    }
    expect(seen).toEqual([new Error(message)]);
  });
}

const routes: Array<[name: string, drive: (s: Session) => void, shown: string[]]> = [
  [
    "a refused save",
    (s) => {
      vi.spyOn(workspace, "applyEdit").mockResolvedValue(false);
      s.edit();
    },
    [`Quoll could not save /${SHOWN}.md. Reload the file or try again.`],
  ],
  [
    "a save that failed with an error",
    (s) => {
      vi.spyOn(workspace, "applyEdit").mockRejectedValue(linkError());
      s.edit();
    },
    [`Failed to save: ${SHOWN}`],
  ],
  [
    "an internal error while a save completed",
    (s) => {
      expectRejection("compare failed");
      vi.spyOn(workspace, "applyEdit").mockImplementation(async () => {
        compare.fails = true;
        return false;
      });
      s.edit();
    },
    [`Quoll hit an internal error while completing a save of /${SHOWN}.md.`],
  ],
  [
    "a draft that a closed editor could not save",
    (s) => {
      vi.spyOn(workspace, "applyEdit").mockRejectedValue(linkError());
      s.edit();
      s.dispose();
    },
    [
      `Quoll could not save an edit to /${SHOWN}.md.`,
      `Quoll could not reopen the unsaved draft for /${SHOWN}.md.`,
    ],
  ],
  [
    "a failed switch to the text editor",
    (s) => {
      vi.spyOn(commands, "executeCommand").mockRejectedValue(linkError());
      s.send({ type: "switch-to-text" });
    },
    [`Quoll: could not open the text editor: ${SHOWN}`],
  ],
  [
    "a failed reload after a change on disk",
    (s) => {
      vi.spyOn(workspace.fs, "readFile").mockResolvedValue(new TextEncoder().encode("on disk"));
      vi.spyOn(window, "showWarningMessage").mockImplementation(
        (async (_message: string, reload: string) => reload) as never
      );
      vi.spyOn(commands, "executeCommand").mockRejectedValue(linkError());
      s.fsChange();
    },
    [`Quoll: could not reload the file from disk: ${SHOWN}`],
  ],
  [
    "unsaved changes that could not be restored",
    (s) => {
      vi.spyOn(workspace, "applyEdit").mockRejectedValue(linkError());
      s.revert();
      fireTabChange({
        opened: [],
        changed: [],
        closed: [{ input: new TabInputText({ toString: () => URI } as never) }],
      });
    },
    [`Quoll could not restore your unsaved changes after closing the editor: ${SHOWN}`],
  ],
  [
    "text that a page kept",
    (s) => s.send({ type: "kept-text", id: "1", name: LINK, texts: ["a"], complete: true }),
    [`Quoll could not reopen the unsaved draft for ${SHOWN}.`],
  ],
];

describe("panel notifications", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => {
    compare.fails = false;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each(routes)("carry no link from a path or an error: %s", async (_name, drive, shown) => {
    const error = vi.spyOn(window, "showErrorMessage");
    const warning = vi.spyOn(window, "showWarningMessage");
    const session = setup();
    drive(session);
    await vi.advanceTimersByTimeAsync(1000);
    const messages = [...warning.mock.calls, ...error.mock.calls].map(([message]) => message);
    for (const text of shown) {
      expect(messages).toContainEqual(expect.stringContaining(text));
    }
    expect(messages.join("\n")).not.toMatch(/[[\]]/);
    session.dispose();
  });

  it("keeps the edits, with no second message, when the disk-change prompt cannot show", async () => {
    vi.spyOn(workspace.fs, "readFile").mockResolvedValue(new TextEncoder().encode("on disk"));
    const failure = new Error("host detached");
    const warning = vi.spyOn(window, "showWarningMessage").mockRejectedValue(failure);
    const error = vi.spyOn(window, "showErrorMessage");
    const execute = vi.spyOn(commands, "executeCommand");
    const session = setup();
    session.fsChange();
    await vi.advanceTimersByTimeAsync(1000);
    expect(warning).toHaveBeenCalledOnce();
    expect(console.error).toHaveBeenCalledExactlyOnceWith(
      "[quoll] showWarningMessage rejected",
      failure
    );
    expect(execute).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    session.dispose();
  });
});
