import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QuollEditorPanel } from "../../../src/extension/session/quoll-editor-panel.js";
import { PROTOCOL_VERSION } from "../../../src/shared/protocol.js";

// Panel-level pins for the will-save listener's guards: it holds a save only
// for its OWN document, and only once the webview has sent `ready` (an
// unseeded webview cannot answer, so holding would only stall the save).
// The flush/ack/timeout mechanics themselves are pinned in save-flush.test.ts
// and the E2E save-flushes-pending-edit.test.ts.

type WillSave = (e: {
  document: { uri: { toString(): string } };
  waitUntil: (p: Promise<unknown>) => void;
}) => void;
const willSave: WillSave[] = [];

vi.mock("vscode", async (importOriginal) => {
  const stub = await importOriginal<typeof import("../vscode-stub.js")>();
  const event = () => ({ dispose() {} });
  return {
    ...stub,
    StatusBarAlignment: { Right: 2 },
    Disposable: {
      from: (...items: Array<{ dispose(): void }>) => ({
        dispose: () =>
          items.forEach((i) => {
            i.dispose();
          }),
      }),
    },
    window: { ...stub.window, activeColorTheme: { kind: 1 }, onDidChangeActiveColorTheme: event },
    workspace: {
      ...stub.workspace,
      onDidChangeTextDocument: event,
      onWillSaveTextDocument: (cb: WillSave) => {
        willSave.push(cb);
        return { dispose() {} };
      },
    },
  };
});

// `untitled` keeps the panel off the file-system watcher path (not stubbed).
const OWN = "untitled:draft.md";

function setup() {
  let inbound!: (message: unknown) => void;
  let dispose!: () => void;
  const sent: Array<{ type: string; requestId?: string }> = [];
  const uri = { scheme: "untitled", fsPath: "/draft.md", toString: () => OWN };
  const document = {
    uri,
    version: 1,
    eol: 1,
    languageId: "markdown",
    isDirty: false,
    getText: () => "seed",
    save: vi.fn(),
  };
  const panel = {
    active: true,
    visible: true,
    webview: {
      postMessage: vi.fn((m: { type: string; requestId?: string }) => {
        sent.push(m);
        return Promise.resolve(true);
      }),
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
  const slot = () => ({ show() {}, hide() {}, dispose() {} });
  const harness = {
    buildWebviewHtmlOverride: () => "",
    newStatusBarItem: slot,
    recordEvent: vi.fn(),
    recordInbound: vi.fn(),
    setActivePanel: vi.fn(),
    recordError: vi.fn(),
  };
  const provider = new QuollEditorPanel(
    {
      extensionUri: { path: "/extension" },
      subscriptions: [],
      // The panel reads the view-state store on `ready`.
      workspaceState: { get: () => undefined, update: () => Promise.resolve() },
    } as never,
    harness as never
  );
  provider.resolveCustomTextEditor(document as never, panel as never, {} as never);
  /** Fire every registered will-save listener; return what was handed to waitUntil. */
  const save = (target: string): Promise<unknown>[] => {
    const held: Promise<unknown>[] = [];
    for (const cb of willSave) {
      cb({ document: { uri: { toString: () => target } }, waitUntil: (p) => held.push(p) });
    }
    return held;
  };
  const flushRequests = () => sent.filter((m) => m.type === "save-flush");
  return { inbound, dispose, save, flushRequests };
}

describe("panel will-save listener guards", () => {
  beforeEach(() => {
    willSave.length = 0;
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("does not hold a save before the webview is ready", async () => {
    const s = setup();
    expect(willSave).toHaveLength(1);
    expect(s.save(OWN)).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(s.flushRequests()).toHaveLength(0);
    s.dispose();
  });

  it("does not hold a save of another document", async () => {
    const s = setup();
    s.inbound({ protocol: PROTOCOL_VERSION, type: "ready" });
    expect(s.save("untitled:other.md")).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(s.flushRequests()).toHaveLength(0);
    s.dispose();
  });

  it("holds its own document's save until the webview acks the flush", async () => {
    const s = setup();
    s.inbound({ protocol: PROTOCOL_VERSION, type: "ready" });
    const held = s.save(OWN);
    expect(held).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(0);
    const [request] = s.flushRequests();
    expect(request?.requestId).toEqual(expect.any(String));
    let released = false;
    void held[0]?.then(() => {
      released = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(released).toBe(false);
    s.inbound({
      protocol: PROTOCOL_VERSION,
      type: "save-flush-done",
      requestId: request?.requestId,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(released).toBe(true);
    s.dispose();
  });
});
