// Minimal stub of the `vscode` module surface for vitest.
//
// The extension host code imports from "vscode", which is only resolvable
// inside a live VS Code runtime. Pure unit tests cannot pull that module,
// so vitest aliases "vscode" to this stub. We only export the surfaces
// actually touched from helpers under test — currently `Uri.joinPath`,
// returning a predictable plain object that can be wrapped by a fake
// `webview.asWebviewUri` in tests.
//
// Keep this file dependency-free and stable: every new helper that imports
// from "vscode" should either avoid the import (preferred) or add a single
// surface here with a one-line rationale.

export type StubUri = { path: string; scheme?: string; fsPath?: string };

export const Uri = {
  // dead-tabs.ts names files from the URIs in its record.
  parse: (value: string): StubUri => ({ path: value.replace(/^\w+:(\/\/)?/, "") }),
  // Real vscode.Uri.joinPath resolves `.` / `..` segments. Mirror that here
  // so helpers that derive a parent folder via joinPath(uri, "..") are
  // testable under the stub. Callers passing only plain segments are
  // unaffected (no `.`/`..` to collapse).
  joinPath: (base: StubUri, ...segments: string[]): StubUri => {
    const joined = [base.path, ...segments].join("/");
    const isAbsolute = joined.startsWith("/");
    const out: string[] = [];
    for (const seg of joined.split("/")) {
      if (seg === "" || seg === ".") {
        continue;
      }
      if (seg === "..") {
        out.pop();
        continue;
      }
      out.push(seg);
    }
    const path = (isAbsolute ? "/" : "") + out.join("/");
    return { ...(base.scheme === undefined ? {} : { scheme: base.scheme }), path, fsPath: path };
  },
};

// Minimal RelativePattern: helpers under test only construct it (base + glob);
// the real matching happens inside VS Code, exercised by e2e.
export class RelativePattern {
  constructor(
    public readonly base: unknown,
    public readonly pattern: string
  ) {}
}

// `extension.ts` module-load surface: extension.activate.test.ts asserts
// both Production and Test branches by loading the module under vitest's
// vscode alias. The activate body references commands/window/workspace
// lazily (only when `quoll.editWith` fires), but module-load reads
// ExtensionMode at the type level only — values are read inside activate.
// These no-op stubs let the import + activate call succeed without a
// live host. window.activeTextEditor stays undefined so the inner
// command never reaches its body in tests.
export const ExtensionMode = {
  Production: 1,
  Development: 2,
  Test: 3,
} as const;

// document-canonical.ts reads document.eol to pick the separator.
// Values match the real vscode.EndOfLine enum (LF = 1, CRLF = 2).
export const EndOfLine = {
  LF: 1,
  CRLF: 2,
} as const;

// theme-kind.ts maps ColorThemeKind → the wire ThemeKind.
// Values match the real vscode.ColorThemeKind enum.
export const ColorThemeKind = {
  Light: 1,
  Dark: 2,
  HighContrast: 3,
  HighContrastLight: 4,
} as const;

// default-editor.ts checks the File bit on workspace filesystem results.
export const FileType = {
  Unknown: 0,
  File: 1,
  Directory: 2,
  SymbolicLink: 64,
} as const;

export const commands = {
  registerCommand: (_id: string, _cb: (...args: unknown[]) => unknown) => ({
    dispose: (): void => undefined,
  }),
  executeCommand: async (..._args: unknown[]): Promise<unknown> => undefined,
};

// Minimal Tabs-API surface. toggle-editor.ts does `import { TabInputCustom }`
// and reads `window.tabGroups`. The import binding must resolve at module load.
// toggle-editor.test.ts's forward-command cases drive reopenActiveQuollTabAsText
// over these stubs: they set `window.tabGroups.activeTabGroup.activeTab` and the
// real findSourceTab reads it (plus `all`), so keep both shapes intact.
export class TabInputCustom {
  constructor(
    public readonly uri: StubUri,
    public readonly viewType: string
  ) {}
}

export class TabInputText {
  constructor(public readonly uri: StubUri) {}
}

// toggle-editor.test.ts puts a diff tab in the active slot to pin that
// `quoll.toggleEditor` never swaps a markdown diff side into Quoll.
export class TabInputTextDiff {
  constructor(
    public readonly original: StubUri,
    public readonly modified: StubUri
  ) {}
}

// Capturable listener registry for onDidChangeActiveTextEditor, which
// caret-handoff-wiring.test.ts drives deterministically — no live VS Code host. It constructs the real wiring (which registers via this) and
// then fires a synthetic activation through `fireActiveTextEditor` to drive
// `activeEditorSub`. `resetStubEditorListeners` clears it between tests so a
// torn-down wiring's stale listener never leaks across cases. Additive + inert
// for every other unit test (nothing else fires it).
//
// onDidChangeTextEditorSelection gets the same treatment
// (`fireTextEditorSelection`) so the wiring's selectionSub filters are pinned
// against the real listener; the same reset clears both registries.
type ActiveTextEditorListener = (editor: unknown) => void;
const stubActiveTextEditorListeners: ActiveTextEditorListener[] = [];
type TextEditorSelectionListener = (event: unknown) => void;
const stubTextEditorSelectionListeners: TextEditorSelectionListener[] = [];

export function fireActiveTextEditor(editor: unknown): void {
  for (const cb of [...stubActiveTextEditorListeners]) {
    cb(editor);
  }
}

export function fireTextEditorSelection(event: unknown): void {
  for (const cb of [...stubTextEditorSelectionListeners]) {
    cb(event);
  }
}

// onDidChangeVisibleTextEditors, for quoll-return.test.ts: the return to a Quoll
// tab waits until the text editor shows.
type VisibleTextEditorsListener = (editors: unknown) => void;
const stubVisibleTextEditorsListeners = new Set<VisibleTextEditorsListener>();

export function fireVisibleTextEditors(editors: unknown): void {
  for (const cb of [...stubVisibleTextEditorsListeners]) {
    cb(editors);
  }
}

export function resetStubEditorListeners(): void {
  stubVisibleTextEditorsListeners.clear();
  stubActiveTextEditorListeners.length = 0;
  stubTextEditorSelectionListeners.length = 0;
}

// Capturable listener registry for window.tabGroups.onDidChangeTabs — the event
// surface-restore-watcher.test.ts fires synthetically to drive the watcher's
// per-URI in-flight guard (no live tab model under vitest). Same shape as
// stubActiveTextEditorListeners above: the returned disposable really
// unregisters, and resetStubTabListeners clears the registry between tests so a
// torn-down watcher's stale listener never leaks across cases. Additive + inert
// for every other unit test (nothing else fires it; existing callers still get
// a disposable back, they just now really unregister on dispose).
type TabChangeListener = (e: unknown) => void;
const stubTabChangeListeners: TabChangeListener[] = [];

export function fireTabChange(e: unknown): void {
  for (const cb of [...stubTabChangeListeners]) {
    cb(e);
  }
}

// window.tabGroups.onDidChangeTabGroups, for markdown-text-tab.test.ts: moving
// between editor groups changes the active tab without a tab event.
const stubTabGroupChangeListeners: TabChangeListener[] = [];

export function fireTabGroupChange(e: unknown): void {
  for (const cb of [...stubTabGroupChangeListeners]) {
    cb(e);
  }
}

export function resetStubTabListeners(): void {
  stubTabChangeListeners.length = 0;
  stubTabGroupChangeListeners.length = 0;
}

// VS Code's own lookup: the English text is the key, and it is also what shows
// without a translation. A test sets `bundle` to see a translation.
export const l10n = {
  bundle: undefined as Record<string, string> | undefined,
  t: (message: string, ...args: (string | number | boolean)[]): string =>
    (l10n.bundle?.[message] ?? message).replace(/\{(\d+)\}/g, (match, n) =>
      String(args[Number(n)] ?? match)
    ),
};

// quoll-return.ts reads the host version.
export const version = "1.151.1";

export const window = {
  get activeTextEditor(): unknown {
    return undefined;
  },
  showInformationMessage: (_msg: string): Thenable<undefined> => Promise.resolve(undefined),
  showWarningMessage: (_msg: string): Thenable<undefined> => Promise.resolve(undefined),
  showErrorMessage: (_msg: string): Thenable<undefined> => Promise.resolve(undefined),
  onDidChangeActiveTextEditor: (cb: ActiveTextEditorListener) => {
    stubActiveTextEditorListeners.push(cb);
    return {
      dispose: (): void => {
        const i = stubActiveTextEditorListeners.indexOf(cb);
        if (i >= 0) {
          stubActiveTextEditorListeners.splice(i, 1);
        }
      },
    };
  },
  onDidChangeVisibleTextEditors: (cb: VisibleTextEditorsListener) => {
    stubVisibleTextEditorsListeners.add(cb);
    return {
      dispose: (): void => {
        stubVisibleTextEditorsListeners.delete(cb);
      },
    };
  },
  onDidChangeTextEditorSelection: (cb: TextEditorSelectionListener) => {
    // A fresh entry per subscription, so a handle removes only its own
    // registration (idempotent, and blind to a later re-registration of cb).
    const entry: TextEditorSelectionListener = (event) => cb(event);
    stubTextEditorSelectionListeners.push(entry);
    return {
      dispose: (): void => {
        const i = stubTextEditorSelectionListeners.indexOf(entry);
        if (i >= 0) {
          stubTextEditorSelectionListeners.splice(i, 1);
        }
      },
    };
  },
  // context-handoff-wiring's tier-0 reveal reads visibleTextEditors and calls
  // showTextDocument; context-handoff-wiring.test.ts drives that path. Inert
  // defaults: no visible editors, the reveal resolves.
  visibleTextEditors: [] as unknown[],
  showTextDocument: (_doc: unknown, _options?: unknown): Thenable<unknown> =>
    Promise.resolve(undefined),
  tabGroups: {
    activeTabGroup: { activeTab: undefined as unknown },
    all: [] as unknown[],
    // finalizeSurfaceSwap's real close step. Resolves true (closed);
    // toggle-editor.test.ts spies on it to see which tab a swap closes.
    close: (_tab: unknown, _preserveFocus?: boolean): Thenable<boolean> => Promise.resolve(true),
    onDidChangeTabs: (listener: TabChangeListener) => {
      stubTabChangeListeners.push(listener);
      return {
        dispose: (): void => {
          const i = stubTabChangeListeners.indexOf(listener);
          if (i >= 0) {
            stubTabChangeListeners.splice(i, 1);
          }
        },
      };
    },
    onDidChangeTabGroups: (listener: TabChangeListener) => {
      stubTabGroupChangeListeners.push(listener);
      return {
        dispose: (): void => {
          const i = stubTabGroupChangeListeners.indexOf(listener);
          if (i >= 0) {
            stubTabGroupChangeListeners.splice(i, 1);
          }
        },
      };
    },
  },
};

// workspace.onDidChangeTextDocument, for dead-tabs.test.ts.
type TextDocumentListener = (e: unknown) => void;
const stubTextDocumentListeners = new Set<TextDocumentListener>();

export function fireTextDocumentChange(document: unknown): void {
  for (const cb of [...stubTextDocumentListeners]) {
    cb({ document, contentChanges: [] });
  }
}

// workspace.onWillRenameFiles / onDidRenameFiles, for the same test.
type RenameListener = (e: unknown) => void;
const stubRenameListeners = { will: new Set<RenameListener>(), did: new Set<RenameListener>() };

export function fireRename(when: "will" | "did", ...oldUris: unknown[]): void {
  for (const cb of [...stubRenameListeners[when]]) {
    cb({ files: oldUris.map((oldUri) => ({ oldUri })) });
  }
}

const renameEvent = (when: "will" | "did") => (cb: RenameListener) => {
  stubRenameListeners[when].add(cb);
  return {
    dispose: (): void => {
      stubRenameListeners[when].delete(cb);
    },
  };
};

export const workspace = {
  onWillRenameFiles: renameEvent("will"),
  onDidRenameFiles: renameEvent("did"),
  onDidChangeTextDocument: (cb: TextDocumentListener) => {
    stubTextDocumentListeners.add(cb);
    return {
      dispose: (): void => {
        stubTextDocumentListeners.delete(cb);
      },
    };
  },
  // context-handoff-wiring builds the @-mention path from this.
  asRelativePath: (_uri: unknown): string => "doc.md",
  // finalizeSurfaceSwap's real openDoc. A clean doc, so a swap reaches the close
  // step without saving (toggle-editor.test.ts's reverse-swap controls).
  openTextDocument: (_uri: unknown): Thenable<{ isDirty: boolean }> =>
    Promise.resolve({ isDirty: false }),
  fs: {
    isWritableFileSystem: (_scheme: string): boolean => true,
    // image-write-wiring's writeImage closure calls createDirectory (idempotent
    // assets/ create) before writing. No-op resolves so the unit test's happy
    // path reaches the write override.
    createDirectory: (_uri: unknown): Thenable<void> => Promise.resolve(),
    // Fallback write when no harness override is supplied. The unit test always
    // injects writeFileOverride, so this stays a settled no-op.
    writeFile: (_uri: unknown, _content: Uint8Array): Thenable<void> => Promise.resolve(),
    // disk-conflict-wiring's readDiskText. The wiring unit test spies on it to
    // serve the on-disk bytes.
    readFile: (_uri: unknown): Thenable<Uint8Array> => Promise.resolve(new Uint8Array()),
  },
  // disk-conflict-wiring builds an fs watcher and filters onDidSaveTextDocument
  // by URI. Inert defaults; the wiring unit test spies on both to drive events.
  createFileSystemWatcher: (..._args: unknown[]) => ({
    onDidChange: (_listener: (uri: unknown) => void) => ({ dispose: (): void => undefined }),
    onDidCreate: (_listener: (uri: unknown) => void) => ({ dispose: (): void => undefined }),
    dispose: (): void => undefined,
  }),
  onDidSaveTextDocument: (_listener: (doc: { uri: { toString(): string } }) => void) => ({
    dispose: (): void => undefined,
  }),
  // QuollEditorPanel's constructor reads `quoll.lint.problems.enabled` and
  // subscribes to config changes to gate the Problems lint mirror. Return the
  // caller's default + a no-op disposable so a direct-import unit test that
  // runs the real constructor doesn't crash (no existing test does).
  getConfiguration: (_section?: string) => ({
    get: <T>(_key: string, defaultValue: T): T => defaultValue,
  }),
  onDidChangeConfiguration: (_listener: (e: unknown) => void) => ({
    dispose: (): void => undefined,
  }),
  // revert-rescue-wiring's applyRestoreEdit calls workspace.applyEdit. Default
  // resolves true (success); the wiring unit test overrides via vi.spyOn to drive
  // the ok:false / reject failure arms.
  applyEdit: (_edit: unknown): Thenable<boolean> => Promise.resolve(true),
};

// Defaults to a local window and a successful env.openExternal call.
export const env = {
  sessionId: "session",
  language: "en",
  remoteName: undefined as string | undefined,
  openExternal: (_url: { toString(): string }): Thenable<boolean> => Promise.resolve(true),
};

// lint-diagnostics.ts converts wire line/character ranges into vscode.Range +
// Diagnostic. Real vscode.DiagnosticSeverity: Error=0, Warning=1,
// Information=2, Hint=3.
export const DiagnosticSeverity = {
  Error: 0,
  Warning: 1,
  Information: 2,
  Hint: 3,
} as const;

export class Position {
  constructor(
    public readonly line: number,
    public readonly character: number
  ) {}
}

export class Range {
  constructor(
    public readonly start: Position,
    public readonly end: Position
  ) {}
}

// revert-rescue-wiring.ts's applyRestoreEdit builds a WorkspaceEdit (replace the
// changed span) and applies it via workspace.applyEdit. The unit test spies on
// applyEdit to assert the rescue fired (or did not). Only `replace` is recorded;
// the real ordering/positions are exercised by the panel's e2e.
export class WorkspaceEdit {
  public readonly edits: Array<{ uri: unknown; range: unknown; newText: string }> = [];
  replace(uri: unknown, range: unknown, newText: string): void {
    this.edits.push({ uri, range, newText });
  }
}

// context-handoff-wiring.ts imports Selection + ViewColumn at module load (its
// reveal path builds `new Selection(start, end)` and targets ViewColumn.Active).
// vitest's module transform binds a missing named import to `undefined` (throwing only on deref),
// so the current capture-barrier tests pass without these — but the stub's
// contract is to export every surface a helper under test imports. Added so a
// future test that exercises the reveal (hasSelection:true) does not fault on an
// undefined constructor. Selection mirrors the (anchor, active) overload the
// reveal uses; ViewColumn.Active matches the real vscode enum value (-1).
export class Selection {
  constructor(
    public readonly anchor: Position,
    public readonly active: Position
  ) {}
}

export const ViewColumn = {
  Active: -1,
  Beside: -2,
} as const;

export class Diagnostic {
  source?: string;
  code?: string | number;
  constructor(
    public readonly range: Range,
    public readonly message: string,
    public readonly severity: number = DiagnosticSeverity.Error
  ) {}
}

// QuollEditorPanel owns ONE DiagnosticCollection (keyed by uri) for the lint
// mirror. Only extension.activate.test.ts loads the panel module at unit level
// and it mocks `QuollEditorPanel.register`, so this stub is defensive: it keeps
// a future direct-import unit test from tripping over an undefined `languages`.
export const languages = {
  createDiagnosticCollection: (_name?: string) => ({
    set: (_uri: unknown, _diagnostics?: unknown): void => undefined,
    delete: (_uri: unknown): void => undefined,
    clear: (): void => undefined,
    dispose: (): void => undefined,
  }),
};
