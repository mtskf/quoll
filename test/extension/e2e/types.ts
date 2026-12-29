// Local mirror of the host-side types the E2E suite reads. Kept here
// (rather than `import type`-ing src/) so the test tsconfig's rootDir
// of `.` does not need to widen to cover src/.
//
// These shapes MUST stay aligned with:
//   - src/extension/test-harness.ts   (TestHarness, RecordedEvent, PanelControls)
//   - src/shared/protocol.ts          (DocumentMessage)
// A mismatch surfaces as a tsc error in test/extension/types-equality.test.ts
// (wired via test/extension/tsconfig.unit.json), which is the desired
// loud-failure mode. The message-shape interfaces below are
// structurally pinned by AssertEqual<...> assertions; RecordedEventShape /
// PanelControlsShape / TestHarnessShape are intentionally looser.
//
// Wire shapes mirror src/shared/protocol.ts's `Envelope & { ... }`
// intersection-alias form exactly. The message-shape mirrors below
// are `type X = EnvelopeShape & { ... }` (not `interface X { ... }`)
// because TypeScript's `AssertEqual<A, B>` identity check distinguishes
// an intersection alias from an interface even when the structural shape
// is identical — pinning the same construction style on both sides keeps
// the drift guard exact. The shapes also intentionally do NOT carry
// `readonly` modifiers, matching the canonical wire types.
//
// The `PROTOCOL_VERSION` value is imported from the e2e suite's own
// constants mirror; a vitest guard (test/shared/protocol-version.test.ts)
// keeps that mirror in sync with the canonical export.

import type { TextDocument, Uri, WebviewPanel, WorkspaceEdit } from "vscode";
import type { PROTOCOL_VERSION } from "./constants";

type EnvelopeShape = { protocol: typeof PROTOCOL_VERSION };

// Mirror of the wire ThemeKind (src/shared/protocol.ts THEME_KINDS). Both HC
// kinds are carried distinctly; the webview collapses them to one CSS class.
export type ThemeKindShape = "dark" | "light" | "hc-dark" | "hc-light";

export type DocumentMessageShape = EnvelopeShape & {
  type: "document";
  content: string;
  docVersion: number;
  themeKind: ThemeKindShape;
  canWrite: boolean;
  // Mirror of the wire DocumentEol (src/shared/protocol.ts DOCUMENT_EOLS).
  eol: "\n" | "\r\n";
  // Both required — mirrors the source (see src/shared/protocol.ts).
  externalEpoch: number;
  epochGeneration: number;
  settledEditId: number;
};

export type ReadyMessageShape = EnvelopeShape & {
  type: "ready";
};

export type EditMessageShape = EnvelopeShape & {
  type: "edit";
  content: string;
  baseDocVersion: number;
  editId: number;
};

export type OpenExternalMessageShape = EnvelopeShape & {
  type: "open-external";
  href: string;
};

export type OpenLinkMessageShape = EnvelopeShape & {
  type: "open-link";
  href: string;
};

export type OpenCodeReferenceMessageShape = EnvelopeShape & {
  type: "open-code-reference";
  path: string;
  line?: number;
  col?: number;
};

export type ThemeMessageShape = EnvelopeShape & {
  type: "theme";
  themeKind: ThemeKindShape;
};

// Local mirrors of the preset unions (the e2e tsconfig cannot import from src/).
// types-equality.test.ts pins these against the real protocol unions.
type FontFamilyPrefShape = "default" | "serif" | "sans" | "mono";
type FontSizePrefShape = "small" | "default" | "large" | "x-large";
type LineHeightPrefShape = "compact" | "cozy" | "roomy";
type ContentWidthPrefShape = "narrow" | "medium" | "wide";
type EditorPrefKeyShape =
  | "quoll.editor.fontFamily"
  | "quoll.editor.fontSize"
  | "quoll.editor.lineHeight"
  | "quoll.editor.contentWidth";

export type EditorConfigMessageShape = EnvelopeShape & {
  type: "editor-config";
  lintGutter: boolean;
  proseLint: boolean;
  spellcheck: boolean;
  fontFamily: FontFamilyPrefShape;
  fontSize: FontSizePrefShape;
  lineHeight: LineHeightPrefShape;
  contentWidth: ContentWidthPrefShape;
};

export type UpdateConfigMessageShape = EnvelopeShape & {
  type: "update-config";
  key: EditorPrefKeyShape;
  value: string;
};

export type ResetConfigMessageShape = EnvelopeShape & {
  type: "reset-config";
};

export type CaretReportMessageShape = EnvelopeShape & {
  type: "caret-report";
  line: number;
  character: number;
  selectedChars: number;
};

export type SwitchToTextMessageShape = EnvelopeShape & {
  type: "switch-to-text";
};

export type CaretApplyMessageShape = EnvelopeShape & {
  type: "caret-apply";
  line: number;
  character: number;
};

export type ImageWriteResultMessageShape = EnvelopeShape & {
  type: "image-write-result";
  requestId: string;
} & ({ ok: true; relativePath: string } | { ok: false; relativePath?: undefined });

export type ImageWriteMessageShape = EnvelopeShape & {
  type: "image-write";
  requestId: string;
  data: string;
};

export type DirectoryListingMessageShape = EnvelopeShape & {
  type: "directory-listing";
  requestId: string;
  entries: { name: string; kind: "file" | "directory" }[] | null;
};

export type ListDirectoryMessageShape = EnvelopeShape & {
  type: "list-directory";
  requestId: string;
  dir: string;
};

export type ContextHandoffMessageShape = EnvelopeShape & {
  type: "context-handoff";
  hasSelection: boolean;
  startLine: number;
  endLine: number;
};

export type CodexContextHandoffMessageShape = EnvelopeShape & {
  type: "codex-context-handoff";
};

export type LintDiagnosticWireShape = {
  startLine: number;
  startCharacter: number;
  endLine: number;
  endCharacter: number;
  severity: "warning" | "info";
  code: string;
  message: string;
};

export type LintDiagnosticsMessageShape = EnvelopeShape & {
  type: "lint-diagnostics";
  diagnostics: readonly LintDiagnosticWireShape[];
};

export type FormatCommandMessageShape = EnvelopeShape & {
  type: "format-command";
  action: "bold" | "italic" | "code" | "strike" | "link";
};

export type FormatDocumentMessageShape = EnvelopeShape & { type: "format-document" };
export type SwitchCommandMessageShape = EnvelopeShape & { type: "switch-command" };
export type SwitchAbortedMessageShape = EnvelopeShape & { type: "switch-aborted" };

export type SaveFlushMessageShape = EnvelopeShape & { type: "save-flush"; requestId: string };
export type SaveFlushDoneMessageShape = EnvelopeShape & {
  type: "save-flush-done";
  requestId: string;
};

export type AliveMessageShape = EnvelopeShape & { type: "alive" };
export type KeptTextDoneMessageShape = EnvelopeShape & {
  type: "kept-text-done";
  id: string;
  ok: boolean;
};
export type CanStoreMessageShape = EnvelopeShape & { type: "can-store"; value: boolean };

export type KeptTextMessageShape = EnvelopeShape & { type: "kept-text"; id: string } & {
  name: string;
  texts: string[];
  complete: boolean;
};

export type PastePlainMessageShape = EnvelopeShape & { type: "paste-plain"; text: string };

export type ViewStateWireShape = {
  docLength: number;
  docHash: string;
  anchor: number;
  head: number;
  scrollAnchor: number;
  scrollOffset: number;
  folds: [number, number][];
};

export type ViewStateRestoreMessageShape = EnvelopeShape & {
  type: "view-state-restore";
  state: ViewStateWireShape | null;
};

export type ViewStateSaveMessageShape = EnvelopeShape & {
  type: "view-state-save";
  state: ViewStateWireShape;
};

// Pin the full host→webview union so future variants cannot silently drift.
export type HostToWebviewShape =
  | DocumentMessageShape
  | ThemeMessageShape
  | ImageWriteResultMessageShape
  | DirectoryListingMessageShape
  | EditorConfigMessageShape
  | CaretApplyMessageShape
  | FormatCommandMessageShape
  | FormatDocumentMessageShape
  | SaveFlushMessageShape
  | PastePlainMessageShape
  | SwitchCommandMessageShape
  | SwitchAbortedMessageShape
  | AliveMessageShape
  | KeptTextDoneMessageShape
  | ViewStateRestoreMessageShape;

export type WebviewToHostShape =
  | ReadyMessageShape
  | EditMessageShape
  | OpenExternalMessageShape
  | OpenLinkMessageShape
  | OpenCodeReferenceMessageShape
  | ImageWriteMessageShape
  | ListDirectoryMessageShape
  | SaveFlushDoneMessageShape
  | KeptTextMessageShape
  | CanStoreMessageShape
  | ContextHandoffMessageShape
  | CodexContextHandoffMessageShape
  | LintDiagnosticsMessageShape
  | CaretReportMessageShape
  | SwitchToTextMessageShape
  | UpdateConfigMessageShape
  | ResetConfigMessageShape
  | ViewStateSaveMessageShape;

export interface RecordedEventShape {
  readonly message: { type: string } & Record<string, unknown>;
  readonly timestamp: number;
  /** Sending panel's document URI (see TestHarness.RecordedEvent) — the only
   *  panel identity on a stream every panel shares. Mandatory there, so
   *  mandatory here: a routing assertion must never compare two `undefined`s. */
  readonly uri: string;
}

export interface RecordedInboundShape {
  readonly raw: unknown;
  readonly timestamp: number;
}

// Mirror of the recording `FakeStatusBarItem` surface the E2E suite reads off
// `PanelControls.statusBarItems`. Looser than the host class (methods omitted —
// tests only observe the recorded fields), matching the intentionally-loose
// PanelControls mirror. The one-directional assignability guard in
// types-equality.test.ts pins that the host `FakeStatusBarItem` stays
// assignable to this.
export interface StatusBarItemProbeShape {
  text: string;
  showCount: number;
  hideCount: number;
  disposeCount: number;
  visible: boolean;
  readonly alignment: number | undefined;
  readonly priority: number | undefined;
}

export interface PanelControlsShape {
  readonly document: TextDocument;
  readonly webviewPanel: WebviewPanel;
  simulateInbound(message: WebviewToHostShape): void;
  rawSimulate(raw: unknown): void;
  readonly statusBarItems: readonly StatusBarItemProbeShape[];
  simulateViewStateVisible(): void;
}

export interface TestHarnessShape {
  readonly events: readonly RecordedEventShape[];
  readonly inboundEvents: readonly RecordedInboundShape[];
  readonly activePanel: PanelControlsShape | null;
  openOwnText<T>(uriKey: string, open: () => Thenable<T>): Promise<T>;
  applyEditOverride: ((edit: WorkspaceEdit) => Thenable<boolean>) | null;
  webviewPostMessageOverride:
    | ((message: { type: string } & Record<string, unknown>) => Thenable<boolean>)
    | null;
  openLinkOverride: ((uri: Uri) => Thenable<unknown>) | null;
  openCodeReferenceOverride:
    | ((uri: Uri, line: number | undefined, col: number | undefined) => Thenable<unknown>)
    | null;
  codeReferenceExistsOverride: ((target: Uri, root: Uri) => Thenable<boolean>) | null;
  buildWebviewHtmlOverride: (() => string) | null;
  writeImageFileOverride: ((uri: Uri, content: Uint8Array) => Thenable<void>) | null;
  diskConflictPromptOverride:
    | ((message: string, ...actions: string[]) => Thenable<string | undefined>)
    | null;
  openUntitledOverride: ((content: string) => Thenable<unknown>) | null;
  // Read-only: the host writes `lastError` (via recordError); tests only
  // observe it. Mirrors the getter-only surface on the real TestHarness so
  // a test that tries `harness.lastError = null` (which would corrupt the
  // error-waiter machinery) fails at tsc, not silently at runtime.
  readonly lastError: string | null;
  waitForEvent<T extends RecordedEventShape = RecordedEventShape>(
    predicate: ((e: RecordedEventShape) => e is T) | ((e: RecordedEventShape) => boolean),
    timeoutMs?: number
  ): Promise<T>;
  waitForInbound(
    predicate: (e: RecordedInboundShape) => boolean,
    timeoutMs?: number
  ): Promise<RecordedInboundShape>;
  waitForError(predicate: (msg: string) => boolean, timeoutMs?: number): Promise<string>;
  reset(): void;
  clearEvents(): void;
}
