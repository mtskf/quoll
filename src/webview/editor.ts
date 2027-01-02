// Vanilla CodeMirror mount.
//
// The drain (onReducerCommit) is the SOLE entry point that fires
// edit-sync's replayIfNeeded — the shell calls it synchronously from its
// dispatch wrapper after every state-changing transition. This is what
// guarantees no missed trigger; `replayIfNeeded`'s in-flight / consent
// guards inside edit-sync.ts handle re-entry.

import { history, historyKeymap } from "@codemirror/commands";
import { foldedRanges, forceParsing } from "@codemirror/language";
import { highlightSelectionMatches } from "@codemirror/search";
import {
  Compartment,
  EditorState,
  type StateEffect,
  type Text,
  Transaction,
} from "@codemirror/state";
import { EditorView, keymap, ViewPlugin } from "@codemirror/view";
import { perfNow, perfRecord } from "../shared/perf.js";
import {
  buildSwitchToTextMessage,
  type DirectoryEntry,
  type DocumentMessage,
  type FormatAction,
  type LintDiagnosticWire,
  MAX_CONTENT_LENGTH,
  PROTOCOL_VERSION,
  type ViewStateWire,
  type WebviewToHost,
} from "../shared/protocol.js";
import { applyCaret, type Caret, selectionCharCount, selectionToCaret } from "./cm/caret.js";
import { quollCodeRefClickHandler, quollCodeRefKeymap } from "./cm/code-ref/code-ref-handlers.js";
import { quollCollapseKeymap } from "./cm/collapse/collapse-keymap.js";
import { quollContextHandoffKeymap } from "./cm/context-handoff.js";
import { blockStyle } from "./cm/decorations/block-style.js";
import { blockZoneArrowKeymap } from "./cm/decorations/block-zone-arrow-keymap.js";
import { blockquoteCollapseField } from "./cm/decorations/blockquote-collapse.js";
import { calloutMarkerConcealField } from "./cm/decorations/callout-marker-conceal.js";
import { headingRhythm } from "./cm/decorations/heading-rhythm.js";
import { quollSyntaxReveal } from "./cm/decorations/index.js";
import { proseSpaceMetric } from "./cm/decorations/prose-space-metric.js";
import { quollDefaultKeymap } from "./cm/default-keymap.js";
import { createEditSync } from "./cm/edit-sync.js";
import { type EditorPrefs, editorPrefsField, setEditorPrefsEffect } from "./cm/editor-prefs.js";
import { editorPrefsApply } from "./cm/editor-prefs-apply.js";
import { fencedCodeCollapseField } from "./cm/fenced-code/fenced-code-collapse.js";
import { fencedCodeCopyButton } from "./cm/fenced-code/fenced-code-copy-button.js";
import { fencedCodeEnterKeymap } from "./cm/fenced-code/fenced-code-enter-keymap.js";
import { quollCodeHighlighting } from "./cm/fenced-code/fenced-code-highlight-languages.js";
import { fencedCodeLanguagePicker } from "./cm/fenced-code/fenced-code-language-picker.js";
import { quollFindWidget } from "./cm/find-widget.js";
import { quollFloatingToolbarScroll } from "./cm/floating-toolbar-scroll.js";
import { quollFolding, reconcileReseedFolds } from "./cm/fold/index.js";
import {
  type FormatDocumentResult,
  runFormatDocument,
} from "./cm/format/format-document-command.js";
import { frontmatterBlockField, frontmatterRevealKeymap } from "./cm/frontmatter/index.js";
import { hostLock, setHostLock } from "./cm/host-lock.js";
import { hostDocumentReseed } from "./cm/host-reseed.js";
import { imageBlockField, quollResourceBaseUri } from "./cm/image/index.js";
import { runFormatCommand as runInlineFormat } from "./cm/inline/inline-formatting-commands.js";
import { quollLinkCompletion } from "./cm/link-anchor-completion.js";
import {
  quollLinkClickHandler,
  quollLinkKeymap,
  quollTableLinkOpener,
} from "./cm/link-handlers.js";
import { createLinkPathCompletion } from "./cm/link-path-completion.js";
import { quollLintFixKeymap } from "./cm/lint/apply-fix.js";
import { quollLintGutter } from "./cm/lint/gutter.js";
import { proseLintEnabled, quollLint } from "./cm/lint/index.js";
import { listContinuationKeymap } from "./cm/list/list-continuation-keymap.js";
import { listHangIndent } from "./cm/list/list-hang-indent.js";
import { listIndentKeymap } from "./cm/list/list-indent-keymap.js";
import { quollMarkdownLanguage } from "./cm/markdown.js";
import { quollOutline } from "./cm/outline/index.js";
import {
  quollResetConfigSink,
  quollUpdateConfigSink,
  resetConfigSinkFor,
  updateConfigSinkFor,
} from "./cm/outline/update-config-sink.js";
import { createClipboardPaste } from "./cm/paste/index.js";
import { quollPhrases } from "./cm/phrases.js";
import { quollSecondarySelections } from "./cm/secondary-selections.js";
import {
  computeReseedChange,
  createDocumentSerializer,
  quollDocumentEol,
  splitToCmText,
} from "./cm/seed.js";
import { quollSwitchEditor, setSwitchLock, switchLock } from "./cm/switch-editor.js";
import { tableBlockField } from "./cm/table/index.js";
import { quollTaskCheckboxKeymap } from "./cm/task-checkbox/task-checkbox-command.js";
import {
  quollBlockStyleTheme,
  quollBulletMarkerTheme,
  quollCmLinePaddingTheme,
  quollCollapseToggleTheme,
  quollCopyButtonTheme,
  quollFencedHeaderBarTheme,
  quollHeadingRhythmTheme,
  quollHighlighting,
  quollSearchPanelTheme,
  quollTaskCompletedContentTheme,
  quollTheme,
  quollTokenMarkers,
} from "./cm/theme.js";
import { createViewStatePersistence } from "./cm/view-state/persist.js";
import { quollVisibleEdgeRecovery } from "./cm/visible-edge-recovery.js";
import { getHost } from "./host.js";
import { documentTextAttrs, t } from "./l10n.js";
import { safePostMessage } from "./safe-post-message.js";
import { type Action, canPostEdit, type WebviewState } from "./state.js";

type Dispatch = (action: Action) => void;

// Trailing-debounce window for `caret-report`. `selectionSet` fires on every
// keystroke and every drag-selection tick; the host keeps only the latest
// (`lastKnownCaret`), so coalescing to one trailing post per settle bounds the
// traffic without changing what the host ultimately reads. Shorter than
// edit-sync's DEBOUNCE_MS (300 ms) because a caret is a single {line,character}
// and the pre-switch / teardown flush is the real correctness guarantee — this
// window only trims the mid-move flood.
const CARET_REPORT_DEBOUNCE_MS = 100;

// Worst-case SYNCHRONOUS ceiling (ms) for the ONE forced complete parse before
// reconciling folds after a reseed whose bounded apply-parse left the frontier
// incomplete (large doc). NOT a free wait: ensureSyntaxTree's parse.work does not
// yield the main thread. An already-parsed doc returns instantly (isDone → no
// added jank, no extra dispatch), so this cost is only paid when a reseed left the
// parse incomplete. Mirrors cm/outline/outline-panel.ts's PARSE_BUDGET_MS; kept at
// 500 (not lowered) because the budget caps jank AND fix-coverage together —
// lowering it would drop the fix for the mid-size docs this targets. On a
// pathological multi-MB doc that exceeds it, forceParsing returns false and
// reconcileReseedFolds' own syntaxTreeAvailable guard leaves the mapped fold as-is
// (the pre-existing accepted behaviour). Unlike outline-open, reseed can fire
// passively/repeatedly (external saves), so the caller only pays this when there
// are active folds to reconcile (foldedRanges(...).size > 0 gate). See
// .claude/docs/LEARNING.md.
const RECONCILE_PARSE_BUDGET_MS = 500;

/** How long a handoff waits for the host to hold the view's text. The wait is
 *  normally one post + one apply round-trip; past this the host is not
 *  answering (or the user never stopped typing) and the handoff is abandoned
 *  with a notice. A fixed deadline from the key press, on purpose: a sliding
 *  one could hold a handoff open indefinitely. */
const HANDOFF_SETTLE_TIMEOUT_MS = 2000;

/** How long a pre-save flush waits for the host to hold the view's text. Below
 *  the host's own save-flush timeout so a slow-but-alive webview usually answers
 *  before the host gives up (correctness does not depend on the order). */
const SAVE_SETTLE_TIMEOUT_MS = 900;

export type EditorOptions = {
  parent: HTMLElement;
  nonce: string;
  /** Fresh-read of the shell's reducer state. */
  getState: () => WebviewState;
  /** Stable dispatch closure from the shell. */
  dispatch: Dispatch;
  /** Webview-resource base URI for resolving relative image paths (from the
   *  host's data-resource-base-uri). "" for non-file documents. */
  resourceBaseUri?: string;
  /** Fired ONCE per session when identity transitions cluster (S3b tripwire).
   *  The shell wires it to a low-alarm user-visible notice. Passed straight
   *  through to edit-sync's `onResyncStorm`. */
  onResyncStorm?: () => void;
  /** Offers a failure or partial-result notice through the shell's shared slot. */
  onPasteFailure?: () => void;
  /** Fired from edit-sync's drain when un-acked local bytes were actually LOST —
   *  from EITHER holder it carries them in (a held pre-ack replay buffer, or an
   *  Edit posted and not yet acked). NOT once per discard: a superseded holder
   *  whose bytes the authoritative document still carries fires nothing. At most
   *  once per drain. The shell wires it to a user-visible notice (edit-sync's
   *  console.warn is devtools-only, which is no signal for a normal user).
   *  The full rule lives on `EditSyncOptions.onLocalEditDiscarded` (cm/edit-sync.ts)
   *  — do not restate it here; this is a pass-through.
   */
  onLocalEditDiscarded?: (draft: string) => void;
  /** Fired when edit-sync is holding un-posted edits under a readonly document
   *  (shown at most once per readonly episode). The shell wires it to a
   *  user-visible notice and returns whether that notice was shown — `false`
   *  asks for a retry. Pass-through — the rule lives on
   *  `EditSyncOptions.onReadonlyHold` (cm/edit-sync.ts). */
  onReadonlyHold?: () => boolean;
  /** Fired at each local change, before it is handed to edit-sync: from now on
   *  the view may hold text that the host lacks (`EditorHandle.unsavedTexts`). */
  onLocalChange?: () => void;
  /** Fired when the host refused an Edit and nothing newer is held: the bytes
   *  stay on screen, un-saved. The shell wires it to a user-visible notice.
   *  Pass-through — the rule lives on `EditSyncOptions.onEditRefused`. */
  onEditRefused?: () => void;
  /** Fired when an AI handoff finished waiting, with whether the host holds
   *  the text on screen. `false` (refused or superseded edits, or no ack in
   *  time) means nothing is posted; the shell shows a notice for that and
   *  clears it on a later `true` — without one the chord would simply appear
   *  dead. It reports the SYNC check only: whether the post that follows a
   *  `true` goes out is `safePostMessage`'s to report. Not fired on teardown. */
  onHandoffSynced?: (synced: boolean) => void;
  /** Fired when a switch to text stops without posting and no send-failure
   *  banner already explains why (unsynced timeout, failed post, throw). */
  onSwitchFailed?: () => void;
};

/** The part of a host `DocumentMessage` the editor consumes. An object, not
 *  positional arguments: its same-typed `number` fields would be swappable
 *  without a type error, and the shell already holds exactly this shape.
 *  `eol` is required — the editor never infers the document EOL from
 *  `content` (see `DocumentMessage` in shared/protocol.ts). */
export type HostSnapshot = Pick<
  DocumentMessage,
  | "content"
  | "eol"
  | "canWrite"
  | "docVersion"
  | "externalEpoch"
  | "epochGeneration"
  | "settledEditId"
>;

export type EditorHandle = {
  /** Replace the editor's document from a host snapshot. Returns whether the
   *  in-flight Edit is still awaiting the host's verdict (edit-sync's
   *  `onHostSnapshot`) — the reducer's `editPending`. */
  applyDocument(snapshot: HostSnapshot): boolean;
  /** Fired by the shell after every state-changing dispatch — the SOLE
   *  drain entry point. */
  onReducerCommit(editInFlight: boolean): void;
  /** Teardown/hide flush: push any pending (typed-but-undebounced) Edit AND the
   *  debounced caret-report to the host immediately. Wired by the shell to
   *  visibilitychange:hidden / pagehide / blur so a close cannot silently drop
   *  the last keystrokes OR strand the final caret inside its debounce window.
   *  Delegates to edit-sync's `flush`, which posts even while an Edit is in
   *  flight and then keeps a copy for the next ack to replay. */
  flushPending(): void;
  /** Switch to the text editor once every edit has settled on the host; a no-op
   *  while a switch is already in flight or the host is lost. Never rejects. */
  requestSwitch(): Promise<void>;
  /** Release a posted switch that the host could not complete. */
  abortSwitch(): void;
  /** Teardown: cancel any pending flush, destroy the EditorView, remove
   *  the mount node. */
  dispose(): void;
  /** Take the keyboard focus. */
  focus(): void;
  /** The whole text the view shows, with the document's line endings. */
  currentText(): string;
  /** Every text the host may lack; see `EditSync.unsavedTexts`. */
  unsavedTexts(): string[];
  /** Host replied to an image-write request. On success (relativePath non-null)
   *  and a still-pending requestId on a writable doc, insert `![](relativePath)`
   *  as a standalone block at the mapped anchor through the normal edit pipeline. */
  resolveImageWrite(requestId: string, relativePath: string | null): void;
  resolveDirectoryListing(requestId: string, entries: DirectoryEntry[] | null): void;
  /** Flush the pending debounced Edit and wait for the host to hold the view's
   *  text (bounded), so a save writes the user's last keystrokes. Resolves false
   *  only on teardown (nobody left to tell); true otherwise — a timeout or an
   *  unsynced text still answers, because the host must never wait out its own
   *  timeout on a webview that is alive. Never rejects. */
  flushForSave(): Promise<boolean>;
  /** Toggle the opt-in advisory-lint gutter. Reconfigures a Compartment so the
   *  gutter extension is wholly present (on) or absent (off); off restores the
   *  pixel-identical no-gutter layout. Driven by the host's editor-config push. */
  setLintGutter(enabled: boolean): void;
  /** Toggle the opt-in advisory PROSE lint rules (passive-voice / filler-words /
   *  long-sentence). Reconfigures the prose-lint Compartment so the proseLintEnabled
   *  facet flips; the lint re-runs after its debounce and adds/clears the prose
   *  underlines when the run finishes, which on a large document can be several
   *  hundred ms later. Driven by the host's editor-config push. */
  setProseLint(enabled: boolean): void;
  /** Toggle the native (Electron) spellchecker on the contenteditable surface.
   *  Reconfigures a Compartment holding `EditorView.contentAttributes` so the
   *  `spellcheck` attribute on `.cm-content` flips true/false. Driven by the
   *  host's editor-config push; whether the red underlines actually paint is
   *  the webview host's (VS Code/Electron) call, not ours. */
  setSpellcheck(enabled: boolean): void;
  /** Apply the host-pushed editor-surface presets. NOT same-value-guarded — a
   *  same-value push is the pending-clear signal (see the setter body). Driven
   *  by editor-config. */
  setEditorPrefs(prefs: EditorPrefs): void;
  /** Run an inline-format action on the current selection. Rides the normal
   *  dispatch -> edit-sync pipeline; a no-op when the view is read-only. */
  runFormatCommand(action: FormatAction): void;
  /** Insert plain text over every selection range of the focused editor, one line per
   *  range when the counts match. */
  pastePlain(text: string): void;
  /** Run the whole-document Format command as ONE transaction (single undo
   *  step). Rides the normal dispatch -> edit-sync pipeline; a no-op when the
   *  view is read-only or the document is already in normal form. Returns what
   *  happened so the shell can say so (see `FormatDocumentResult`). */
  runFormatDocument(): FormatDocumentResult;
  /** Apply a host-pushed caret (one-shot editor-switch handoff). Focuses the
   *  view — only when this webview already owns focus — so CodeMirror paints the
   *  cursor, then dispatches a selection-only transaction (no document mutation)
   *  clamped to the live doc, suppressing the echo caret-report. The dispatch is
   *  skipped when the caret is already at the target; the focus is not. */
  applyRemoteCaret(caret: Caret): void;
  /** The host's one-shot view-state restore (`view-state-restore`; `null` when
   *  nothing is stored). Held until the first Document has been applied
   *  (`noteDocumentApplied`), then applied at most once as a selection/effects-
   *  only dispatch — skipped if the user already interacted. Pure side channel. */
  applyViewState(state: ViewStateWire | null): void;
  /** Called by the shell after each successful `applyDocument`: opens the
   *  view-state restore gate on the first one. */
  noteDocumentApplied(): void;
  /** Would an incoming Document's identity pair be an identity transition against
   *  the currently recorded pair? (S3b) The shell calls this BEFORE applyDocument
   *  so it can bypass its whole-Document stale-version drop and thread the
   *  `adopt` flag to the reducer. Delegates to edit-sync's pure predicate. */
  isIdentityTransition(externalEpoch: number, epochGeneration: number): boolean;
};

/** Ship the Edit message, then dispatch `post-edit` in the same tick.
 *  Returns `true` if the host accepted the message (postMessage did not
 *  throw), `false` otherwise — edit-sync consumes the boolean to decide
 *  whether to retain the buffer. */
function postEditMessage(
  dispatch: Dispatch,
  content: string,
  baseDocVersion: number,
  editId: number
): boolean {
  if (content.length > MAX_CONTENT_LENGTH) {
    // The host boundary validator (isBoundedContent, shared/protocol.ts) drops
    // an over-limit `edit` with only a console.warn — no
    // ack Document. Without this pre-check editInFlight would latch forever,
    // every later keystroke's replay would be suppressed, and the user would
    // get NO signal that nothing is reaching disk. Route to the send-failure
    // banner and return false —
    // edit-sync's callers keep the buffer and never latch editInFlight. Each
    // subsequent keystroke clears the gate (local-edit-attempt) and re-attempts
    // the post, which lands back here and re-arms the banner while the doc stays
    // over-limit, so no oversized edit ever reaches the host.
    dispatch({
      type: "send-failure",
      message: t(
        "document is too large to send (over {0} characters)",
        MAX_CONTENT_LENGTH.toLocaleString()
      ),
    });
    return false;
  }
  const message: WebviewToHost = {
    protocol: PROTOCOL_VERSION,
    type: "edit",
    content,
    baseDocVersion,
    editId,
  };
  const postStart = QUOLL_PERF ? perfNow() : 0;
  const ok = safePostMessage(getHost(), message, "edit", (err) => {
    const detail = err instanceof Error ? err.message : String(err);
    try {
      dispatch({
        type: "send-failure",
        message: t("Could not send edit to host: {0}", detail),
      });
    } catch (dispatchErr) {
      // Not a reducer throw (state.ts's send-failure case is a pure spread
      // and cannot throw) — sendFailure is already committed by the time this
      // catches. The realistic source is shell.ts's dispatch
      // side effects: renderBanners' DOM write, or the synchronous re-entrant
      // drain (onReducerCommit -> edit-sync.replayIfNeeded -> postEditMessage).
      // In that case editInFlight recovers correctly, but the "Cannot send edit"
      // banner never reached the DOM for this tick — log it so that failure
      // mode is diagnosable.
      console.error(
        "[quoll] send-failure dispatch itself failed (banner may not have rendered)",
        dispatchErr
      );
    }
  });
  if (ok && QUOLL_PERF) {
    perfRecord("webview:postMessage", perfNow() - postStart);
  }
  if (ok) {
    // AFTER the send, never before: the reducer's in-flight flag is a RECEIPT
    // for an Edit the host will answer. Raised before a post that then fails,
    // the failure arm would have to lower it — and that also lowers it for an
    // EARLIER Edit still awaiting its ack (a failed force-post during an apply),
    // which breaks single-flight and lets a handoff read "settled" mid-apply.
    try {
      dispatch({ type: "post-edit" });
    } catch (dispatchErr) {
      console.error("[quoll] post-edit dispatch itself failed", dispatchErr);
    }
  }
  return ok;
}

export function mountEditor(opts: EditorOptions): EditorHandle {
  const mount = document.createElement("div");
  const initialCanWrite = opts.getState().canWrite;
  mount.className = `quoll-editor${initialCanWrite ? "" : " read-only"}`;
  opts.parent.appendChild(mount);

  const editableComp = new Compartment();
  // Carries the document's EOL (cm/seed.ts's quollDocumentEol), NOT CodeMirror's
  // lineSeparator. Reconfigured inside the reseed dispatch so the EOL and the
  // document are installed by the same state commit.
  const docEolComp = new Compartment();
  const lintGutterCompartment = new Compartment();
  const lintGutterExtension = quollLintGutter();
  // Opt-in advisory prose-lint gate: a Compartment holding the proseLintEnabled
  // facet value, reconfigured by the host's editor-config push (setProseLint
  // below). Defaults to `false` (matching the quoll.lint.prose.enabled default),
  // so the prose rules stay dormant until the host pushes the live setting.
  const proseLintCompartment = new Compartment();
  // Native-spellcheck toggle: a Compartment holding EditorView.contentAttributes
  // so the `spellcheck` attribute on the contenteditable `.cm-content` flips.
  // Reconfigured by the host's editor-config push (setSpellcheck below).
  const spellcheckCompartment = new Compartment();
  const spellcheckAttrs = (enabled: boolean) =>
    EditorView.contentAttributes.of({ spellcheck: String(enabled) });
  let seeding = false;
  // Echo-suppression for the editor-switch caret handoff. Set true around the
  // selection-only dispatch in applyRemoteCaret so the updateListener below
  // does NOT bounce the just-applied caret straight back as a caret-report.
  // Same shape as `seeding` (a closure-local boolean, cleared in a finally).
  // The round-trip is doc-neutral and same-value, so this only trims traffic.
  let applyingRemoteCaret = false;
  // Mirrors the compartment's default-off state so a redundant `false` push
  // (the eager-seed + ready double-send, or an unrelated config change) is a
  // no-op instead of a churn-inducing reconfigure.
  let lintGutterEnabled = false;
  // Mirrors the prose-lint compartment's default-off state so a redundant same-
  // value push (the eager-seed + ready double-send, or an unrelated config
  // change) is a no-op instead of a churn-inducing reconfigure — same posture as
  // the gutter. Named distinctly from the `proseLintEnabled` facet to avoid shadowing.
  let proseLintOn = false;
  // Mirrors the spellcheck compartment's initial state (default ON, matching
  // the `quoll.editor.spellcheck` default) so a redundant same-value push is a
  // no-op instead of a churn-inducing reconfigure — same posture as the gutter.
  let spellcheckEnabled = true;

  // The serializer keeps its last result, so repeated reads of an unchanged
  // document cost nothing.
  const serialize = createDocumentSerializer();
  // The live document as the HOST's bytes: the CM interior is LF, and the
  // document's own EOL is applied on the way out (cm/seed.ts) — what
  // state.sliceDoc() used to do implicitly through the lineSeparator facet.
  // ONE definition on purpose, because both readers must agree byte for byte:
  // edit-sync's buffers are this function's output, and `applyDocument` compares
  // its result against the host's content. Two separately written conversions
  // could drift. If their TEXT differed, the ack fold would no longer recognise
  // the held bytes and an ack would rewind newer keystrokes; if only their line
  // endings differed, a matching Document would be diffed for nothing.
  // Reads `view.state` at call time, so a call made BEFORE a reseed dispatch sees
  // the OLD EOL (docEolComp is reconfigured inside that dispatch); never hoist
  // the facet read out of this closure.
  const serializeForHost = (): string =>
    serialize(view.state.doc, view.state.facet(quollDocumentEol));

  // edit-sync owns single-flight + debounce + buffer/replay. canPost is
  // the shared save-policy gate (canPostEdit, state.ts) — the SAME
  // predicate the reducer's post-edit case consults, so the gate cannot
  // drift between the two. Capability + in-flight stay edit-sync's own
  // concern (see the canPostEdit contract). getState is the shell's stable
  // closure → no stale read.
  const sync = createEditSync({
    getDoc: serializeForHost,
    canPost: () => canPostEdit(opts.getState()),
    post: (content, baseDocVersion, editId) =>
      postEditMessage(opts.dispatch, content, baseDocVersion, editId),
    onResyncStorm: opts.onResyncStorm,
    onLocalEditDiscarded: opts.onLocalEditDiscarded,
    onReadonlyHold: opts.onReadonlyHold,
    onEditRefused: opts.onEditRefused,
    // Bring the view forward to bytes edit-sync still holds un-acked, through
    // the SAME reseed transaction a host Document uses (non-history, annotated
    // `hostDocumentReseed`, `seeding`-guarded so it is not read back as a local
    // edit, main caret clamped, folds reconciled). No effects and no callback:
    // nothing about the host's snapshot changed, only what the view shows.
    showHeld: (content) => replaceViewText(splitToCmText(content), []),
  });

  const clipboardPaste = createClipboardPaste({
    canWrite: () => opts.getState().canWrite,
    post: (message) => getHost().postMessage(message),
    onFailure: () => opts.onPasteFailure?.(),
  });
  const pathCompletion = createLinkPathCompletion((message) => getHost().postMessage(message));

  // Per-document view state (folds, scroll anchor, primary selection) for the
  // host's workspace store. Pure side channel: a failed post is logged and
  // reported back as `false`, so the save stays pending and the next save or
  // flush re-posts it; losing one only costs the restored view position, never
  // document bytes.
  const viewState = createViewStatePersistence({
    post: (state) =>
      safePostMessage(
        getHost(),
        { protocol: PROTOCOL_VERSION, type: "view-state-save", state },
        "view-state-save"
      ),
  });

  // Mirror the editor's advisory lint set to the host so it appears in the
  // Problems panel. Display-only side channel: it never blocks a write and
  // carries no document mutation (the host publishes it into a Diagnostic
  // collection and never feeds it through the write-lock pipeline). Failures
  // are logged and swallowed — a dropped mirror is cosmetic and the next
  // debounced compute re-posts, so there is no user-visible data risk.
  const postLintDiagnostics = (diagnostics: readonly LintDiagnosticWire[]): void => {
    const message: WebviewToHost = {
      protocol: PROTOCOL_VERSION,
      type: "lint-diagnostics",
      diagnostics,
    };
    safePostMessage(getHost(), message, "lint-diagnostics");
  };

  // Report the current caret to the host on every selection change (one-shot
  // side channel; the host keeps only the latest for the Quoll→text-editor
  // handoff). Failures are logged and swallowed — a dropped report just means
  // the host carries a slightly older caret on the next switch, never data loss.
  const postCaretReport = (caret: Caret, selectedChars: number): void => {
    const message: WebviewToHost = {
      protocol: PROTOCOL_VERSION,
      type: "caret-report",
      line: caret.line,
      character: caret.character,
      selectedChars,
    };
    safePostMessage(getHost(), message, "caret-report");
  };

  // caret-report trailing debounce. The updateListener schedules the latest
  // caret rather than posting each `selectionSet`; the timer coalesces a burst
  // (typing, drag-selection) into one post CARET_REPORT_DEBOUNCE_MS after it
  // settles. flushCaretReport posts the pending caret NOW at the pre-switch and
  // teardown/hide boundaries — mirroring edit-sync's flush — so the caret the
  // host applies on the Quoll→text switch is the final one, never a report
  // stranded inside the debounce window. (A mid-window report the user overtypes
  // is dropped by design, within the documented tolerance: a slightly older
  // caret on the next switch, never data loss — see postCaretReport above.)
  let pendingCaret: { caret: Caret; selectedChars: number } | null = null;
  let caretTimer: ReturnType<typeof setTimeout> | null = null;
  const clearCaretTimer = (): void => {
    if (caretTimer !== null) {
      clearTimeout(caretTimer);
      caretTimer = null;
    }
  };
  const emitPendingCaret = (): void => {
    if (pendingCaret !== null) {
      const { caret, selectedChars } = pendingCaret;
      pendingCaret = null;
      postCaretReport(caret, selectedChars);
    }
  };
  const scheduleCaretReport = (caret: Caret, selectedChars: number): void => {
    pendingCaret = { caret, selectedChars }; // latest-wins; the burst collapses to one post
    clearCaretTimer();
    caretTimer = setTimeout(() => {
      caretTimer = null;
      emitPendingCaret();
    }, CARET_REPORT_DEBOUNCE_MS);
  };
  // Post the pending caret immediately and cancel the trailing timer (so no
  // duplicate post follows). Fired by the switch button/chord flush callback
  // and by the teardown/hide flush (flushPending).
  const flushCaretReport = (): void => {
    clearCaretTimer();
    emitPendingCaret();
  };
  // Drop a pending caret WITHOUT posting. Two callers, for different reasons:
  //   - dispose: the teardown-signal flushes (visibilitychange:hidden / pagehide
  //     / blur → flushPending) already delivered the final caret while the
  //     transport was live; this only prevents a stray post from a timer that
  //     would otherwise outlive the destroyed view.
  //   - applyRemoteCaret: nothing has delivered the pending caret, and it is
  //     dropped on purpose — the host-supplied caret supersedes it (e.g. a
  //     view-state restore's selection just before the switch caret-apply),
  //     and posting it would overwrite the host's lastKnownCaret.
  const cancelCaretReport = (): void => {
    clearCaretTimer();
    pendingCaret = null;
  };

  // Gate switch-to-text on the edit-sync settled verdict: an Edit that never
  // reached the host (oversize, transport throw) must not let the host reopen
  // stale text and close Quoll. The flag stays set after a successful post so a
  // second press in the post-to-dispose window is a no-op.
  let switchInFlight = false;
  let disposed = false;
  function releaseSwitch(): void {
    if (!disposed && view.state.field(switchLock)) {
      view.dispatch({ effects: setSwitchLock.of(false) });
    }
    switchInFlight = false;
  }

  function abortSwitch(): void {
    if (disposed || !view.state.field(switchLock)) {
      return;
    }
    releaseSwitch();
    opts.onSwitchFailed?.();
  }

  async function requestSwitch(): Promise<void> {
    // A lost host switches nothing, and the pause banner already says why.
    if (switchInFlight || disposed || opts.getState().hostLost) {
      return;
    }
    switchInFlight = true;
    let posted = false;
    try {
      sync.flushIfIdle();
      const outcome = await sync.awaitSettled(HANDOFF_SETTLE_TIMEOUT_MS);
      if (disposed || outcome === "cancelled") {
        return;
      }
      if (outcome !== "settled") {
        if (opts.getState().sendFailure === null) {
          opts.onSwitchFailed?.();
        }
        return;
      }
      flushCaretReport();
      view.dispatch({ effects: setSwitchLock.of(true) });
      posted = safePostMessage(getHost(), buildSwitchToTextMessage(), "switch-to-text");
      if (!posted) {
        releaseSwitch();
        opts.onSwitchFailed?.();
      }
    } catch (err) {
      console.error("[quoll] switch to text failed", err);
      if (!disposed && opts.getState().sendFailure === null) {
        opts.onSwitchFailed?.();
      }
    } finally {
      if (!posted) {
        releaseSwitch();
      }
    }
  }

  // A committed local change → edit-sync. Called from `dispatchTransactions`,
  // NOT an updateListener: CodeMirror commits the state before its DOM phase and
  // wraps each listener in its own try/catch, so a DOM throw skips the listeners
  // and a listener throw is logged and swallowed — both leave the committed edit
  // unscheduled with no sign it never reached the host (SYNC-01). Any throw here
  // becomes a send failure: the banner says nothing is being saved, and the
  // next keystroke's local-edit-attempt below is the retry.
  function noteLocalChange(): void {
    opts.onLocalChange?.();
    try {
      // Send-failure recovery: when the prior Edit could not be sent,
      // the next user keystroke is their retry intent. Two ops in
      // STRICT order before scheduling the debounced flush:
      //   1. discardBuffer — the buffered bytes precede this keystroke; the
      //      synchronous onReducerCommit → replayIfNeeded chain
      //      that fires INSIDE the local-edit-attempt dispatch
      //      below would otherwise post them again and the
      //      banner would flicker. ORDER IS LOAD-BEARING — twice
      //      over: that drain runs INSIDE this call, and
      //      with a buffer in hand it could reach `showHeld`, which
      //      dispatches a reseed on the view — right after the very
      //      update that is delivering the user's keystroke. An
      //      empty buffer keeps the drain out of that step.
      //   2. dispatch(local-edit-attempt) — clears the gate via
      //      the reducer; drain sees empty buffer (step 1) → no-op.
      // Then onLocalChange's debounce reads FRESH getDoc() — which
      // includes the keystroke that was just committed —
      // and ships a retry on the next timer tick. The order
      // regression is pinned by the "synchronous drain does NOT
      // replay stale buffered bytes" test in editor.test.ts.
      if (opts.getState().sendFailure !== null) {
        sync.discardBuffer();
        opts.dispatch({ type: "local-edit-attempt" });
      }
      sync.onLocalChange();
    } catch (err) {
      console.error("[quoll] a committed edit could not be scheduled for sending", err);
      const detail = err instanceof Error ? err.message : String(err);
      try {
        opts.dispatch({
          type: "send-failure",
          message: t("an edit could not be scheduled for sending: {0}", detail),
        });
      } catch (dispatchErr) {
        console.error("[quoll] send-failure dispatch itself failed", dispatchErr);
      }
      // AFTER the send-failure dispatch: its drain finds the gate closed, so
      // the retained bytes are not posted from inside this update. Without the
      // hold, a same-lineage Document (an earlier Edit's ack) finds nothing
      // un-acked, reseeds over the unsent change, and its reducer arm clears
      // the banner — the edit vanishes unseen.
      try {
        sync.retainLocalChange();
      } catch (retainErr) {
        console.error("[quoll] retaining the unscheduled edit failed", retainErr);
      }
    }
  }

  const viewCreateStart = QUOLL_PERF ? perfNow() : 0;
  const view: EditorView = new EditorView({
    parent: mount,
    // `finally`, so a DOM-phase throw still hands the committed edit to
    // edit-sync before it propagates to the dispatcher. Doc identity, not
    // `docChanged`: a throw before the commit leaves the doc as it was, and
    // there is then nothing to send.
    dispatchTransactions(trs, v) {
      // History dispatches with filter:false, so guard the batch at the view boundary.
      if (
        (v.state.field(switchLock) || v.state.field(hostLock)) &&
        trs.some((tr) => tr.docChanged && !tr.annotation(hostDocumentReseed))
      ) {
        return;
      }
      const before = v.state.doc;
      try {
        v.update(trs);
      } finally {
        if (v.state.doc !== before && !seeding) {
          noteLocalChange();
        }
      }
    },
    state: EditorState.create({
      doc: "",
      extensions: [
        EditorView.cspNonce.of(opts.nonce),
        quollPhrases,
        EditorView.contentAttributes.of(documentTextAttrs),
        // Multi-cursor reveal contract (Claude reviewer H1): CodeMirror
        // collapses multi-range selections to the main range unless this
        // facet is on, so every per-caret reveal in the decoration
        // providers would be unreachable for real multi-cursor users
        // without it. The orchestrator regression test enables the facet
        // explicitly; production needs the SAME contract.
        EditorState.allowMultipleSelections.of(true),
        quollSecondarySelections,
        history(),
        keymap.of([...quollDefaultKeymap, ...historyKeymap]),
        // In-editor find & replace over the raw-Markdown text canonical
        // (@codemirror/search core module behind Quoll's own VS Code-like
        // widget, cm/find-widget.ts). A replace is an ordinary transaction,
        // so it rides the normal dispatchTransactions → edit-sync → host write-lock →
        // verified-write pipeline. In read-only
        // mode CM's replace commands return false and the widget omits its replace
        // UI (both guard on EditorState.readOnly, set when canWrite=false), so
        // there is no UI/host divergence. highlightSelectionMatches underlines
        // other occurrences of the current selection. The panel's runtime <style>
        // is nonce-covered by EditorView.cspNonce above, so CSP is unchanged.
        //
        // searchKeymap accepted chords (documented so a future upstream addition
        // is a conscious review point, per plan review): Mod-f open panel;
        // F3 / Mod-g next (Shift → previous); Escape close (panel-scoped);
        // Mod-Shift-l select all copies of the selected text; Mod-Alt-g
        // go-to-line; Mod-d select next occurrence. The widget adds Cmd-Alt-f
        // (macOS) / Ctrl-h (Windows, Linux) to open with replace. None collide with
        // Quoll's existing chords. Enter / Shift-Enter cycling and Alt-Enter
        // (select all matches) are the widget's own handler, not this keymap.
        // Prec.high (inside quollFindWidget) matches the house convention for
        // focus-scoped editor chords (apply-fix / context-handoff / list-indent
        // keymaps) and defends Mod-f against any future defaultKeymap addition.
        // Styled by quollSearchPanelTheme below (an EditorView.theme — CM's panel
        // base styles are injected UNLAYERED, which styles.css's @layer rules
        // cannot beat; see cm/theme.ts).
        quollFindWidget(),
        highlightSelectionMatches(),
        quollSearchPanelTheme,
        quollMarkdownLanguage(),
        // Heading anchors resolve locally and relative paths use host listings.
        quollLinkCompletion(pathCompletion.source),
        pathCompletion.onUpdate,
        quollTheme,
        // Quoll owns the `.cm-line` start padding via --quoll-column-inset-left
        // (cm/theme.ts). An EditorView.theme so the single-class `.cm-line` rule
        // beats CM's unlayered baseTheme `.cm-line { padding: 0 2px 0 6px }` by
        // cascade order — the same token the list-hang decoration reads as its
        // hang base, so base padding and hang move together. See cm/theme.ts.
        quollCmLinePaddingTheme,
        quollHighlighting,
        // Language-scoped sub-language token colours inside fenced code (theme.ts
        // spec, scoped per nested language in fenced-code-highlight-languages.ts).
        // Display-only; scoped so it never styles Markdown prose. Array (one scoped
        // layer per language) → spread.
        ...quollCodeHighlighting,
        // Style-free marker layer: tags strong/link spans with stable classes so
        // the nascent-setext reset can spare their bold/colour (see cm/theme.ts).
        quollTokenMarkers,
        // Fenced-code panel + blockquote rule styling (block-style.ts line
        // decorations). An EditorView.theme (NOT styles.css) so it overrides
        // CM baseTheme's unlayered `.cm-line` padding — see cm/theme.ts.
        quollBlockStyleTheme,
        // Bullet-list marker dot styling (bullet-marker-reveal.ts marks). An
        // EditorView.theme like quollBlockStyleTheme so it beats CM's unlayered
        // baseTheme / syntax-highlight rules on the marked glyph span — see cm/theme.ts.
        quollBulletMarkerTheme,
        // Heading vertical rhythm styling (heading-rhythm.ts line decorations). An
        // EditorView.theme like quollBulletMarkerTheme so the two-class
        // `.cm-line.quoll-heading-rhythm-*` selector beats CM's unlayered baseTheme
        // `.cm-line` padding — see cm/theme.ts.
        quollHeadingRhythmTheme,
        // Completed-task content mute (task-checkbox-reveal.ts mark). An
        // EditorView.theme like quollBulletMarkerTheme so it is pinnable as an
        // exported spec; it overrides the inherited content foreground on the
        // marked span (coloured syntax tokens keep their colour) — see cm/theme.ts.
        quollTaskCompletedContentTheme,
        // Copy-code button overlay styling (position anchor + button look). An
        // EditorView.theme like quollBlockStyleTheme so it overrides CM's
        // unlayered `.cm-line` rules — see cm/theme.ts.
        quollCopyButtonTheme,
        // Header-bar layout for language-tagged fences (reserved strip + gradient
        // bar + labelled picker <select>, incl. the picker's own box model). An
        // EditorView.theme like quollCopyButtonTheme so it overrides CM's unlayered
        // `.cm-line` rules — see cm/theme.ts.
        quollFencedHeaderBarTheme,
        // Collapse-bar styling for long fenced blocks and long blockquotes
        // (cm/collapse/collapse-toggle-widget.ts). An EditorView.theme like
        // quollCopyButtonTheme so it overrides CM's unlayered `.cm-line` rules — see
        // cm/theme.ts.
        quollCollapseToggleTheme,
        quollSyntaxReveal(),
        // Fold gutter (PURE UI activation: codeFolding + foldGutter +
        // quollFoldKeymap). Fold ranges come from two places: heading sections via
        // Quoll's own re-implementation of lang-markdown's headerIndent
        // foldService (in cm/markdown.ts — re-implemented to avoid the markdown()
        // wrapper's HTML language stack), and list items and other blocks via
        // lang-markdown's foldNodeProp on markdownLanguage.parser, MINUS the
        // Blockquote/Paragraph/code-block/Table subtraction (nonFoldableBlocks,
        // also in cm/markdown.ts) so those show no chevron — both dormant until
        // codeFolding mounts.
        // Auto-unfold on caret/edit is
        // native (foldState clears folds under the selection head). View-layer
        // only — folds are foldState decorations, byte-identical round-trip.
        // Chevron placed beside the centred reading column by cm/theme.ts's
        // group-centring.
        quollFolding(),
        // Advisory Markdown lint: a debounced ViewPlugin re-lints the raw doc off
        // the keystroke path and publishes findings via a StateEffect; the field
        // underlines them (wavy, severity-coloured) with a hover message.
        // Display-only (byte-identical round-trip): it never blocks a write. It parses the raw doc itself, so its order relative to the
        // language field is irrelevant to correctness.
        quollLint(postLintDiagnostics),
        // Opt-in advisory-lint gutter (cm/lint/gutter.ts). Held in a
        // Compartment that defaults EMPTY so the centred reading column is
        // pixel-identical until the host pushes editor-config(lintGutter:true)
        // via shell.setLintGutter. A read-only view of lintField — no document
        // mutation.
        lintGutterCompartment.of([]),
        // Opt-in advisory prose-lint gate. The proseLintEnabled facet drives
        // whether the engine runs the prose rules; held in a Compartment so the
        // host's editor-config push (setProseLint) can flip it at runtime.
        // Defaults false (matching quoll.lint.prose.enabled) so no prose
        // underlines appear until the host pushes the live setting. Display-only.
        proseLintCompartment.of(proseLintEnabled.of(false)),
        // Native-spellcheck attribute, held in a Compartment so the host's
        // editor-config push can flip `spellcheck` on the contenteditable
        // `.cm-content` at runtime. Defaults ON (matching quoll.editor.spellcheck)
        // so the native red underlines light up out of the box; the host re-pushes
        // the live setting on seed/ready/change. Display-only — no document mutation.
        spellcheckCompartment.of(spellcheckAttrs(true)),
        // Opt-in autofix: Mod-. applies the fix descriptor of the lint findings
        // on the current line(s) (currently only no-trailing-spaces). The command
        // re-lints fresh and is the SINGLE byte-changing path — display-only lint
        // never mutates on its own. The fix rides the normal dispatch -> edit-sync
        // -> host write-lock pipeline. Prec.high, focus-scoped — see
        // cm/lint/apply-fix.ts for the non-collision reasoning vs VS Code's Quick Fix.
        quollLintFixKeymap(),
        // Publishes `--quoll-prose-space` (the prose font's measured space
        // advance) that listHangIndent's source-column geometry references, so
        // wrapped nested-list lines align under the item text in the proportional
        // body font instead of over-indenting. Order before listHangIndent is
        // cosmetic (the var is read by CSS at paint, not by JS) but keeps the
        // metric producer next to its consumer.
        proseSpaceMetric,
        // List soft-wrap hanging indent: line decorations (text-indent +
        // padding) so wrapped bullet/ordered/task continuation lines hang
        // under the item content. Standalone (not folded into
        // quollSyntaxReveal, which arbitrates INLINE reveals vs block zones;
        // this is line-only and selection-independent).
        listHangIndent,
        // Heading vertical rhythm: a line decoration adding per-level `padding-top`
        // ABOVE top-level headings (Notion-style breathing room). Standalone like
        // listHangIndent (line-only), but SELECTION-INDEPENDENT — the space stays
        // regardless of the caret. The matching fold-gutter offset ships in
        // cm/fold/index.ts (headingRhythmFoldGutterLineClass) so the chevron stays
        // aligned; both halves share heading-rhythm.ts's headingRhythmLevel predicate.
        headingRhythm,
        // Block line decorations. `blockStyle` bundles two ViewPlugins:
        // blockquoteRule (selection-INDEPENDENT EXCEPT that a caret move re-walks
        // it too when a blockquote has a concealable fence at a boundary — the
        // cached-flag gate) + fencedCodePanel (selection-aware — a concealed fence
        // row collapses and the panel edge follows the first/last VISIBLE line).
        // Split so a caret move re-walks only the fenced pass in the common
        // (no-boundary-fence) case. Both emit Decoration.line; CodeMirror unions
        // their classes on a shared `> ```…` ` line. Styled by quollBlockStyleTheme above.
        blockStyle,
        // Caret-outside conceal of the [!TYPE] marker (the whole row when untitled,
        // `>` up to the title when titled); publishes that span to
        // quollSyntaxExclusionZones (block-style migrates the -open corner onto the
        // first visible body line only for a hidden untitled row, and the
        // orchestrator drops inline marks overlapping the span). Block widgets MUST
        // come from a StateField.
        calloutMarkerConcealField,
        // Copy-code button: a selection-independent ViewPlugin emitting one
        // inline point widget at each visible fenced block's open line — top-level
        // AND blockquote-/list-nested, per the shared open-line enumerator this
        // and the language picker both route through; the button copies the code
        // body via navigator.clipboard. Display-only (byte-identical round-trip)
        // and absent in read-only mode.
        fencedCodeCopyButton,
        // Language picker: a selection-independent ViewPlugin emitting one inline
        // point widget per fenced block's open line; its <select> rewrites the
        // opening fence's language token via setFenceLanguage. The ONLY fenced-code
        // widget that mutates the document (one guarded info-string edit, byte-clean
        // otherwise). Absent in read-only mode, same as the copy button.
        fencedCodeLanguagePicker,
        // Collapse long fenced blocks (>10 body lines): a block Decoration.replace
        // conceals body lines 11..N behind a "Show more" bar; "Show more"/"Show less"
        // toggle a per-block StateEffect. Block widgets MUST come from a StateField,
        // not a ViewPlugin. Display-only (byte-identical round-trip). Does NOT
        // contribute to quollBlockReplaceZones — the zone is non-atomic and the
        // caret reaches concealed lines via auto-expand (fold parity), not the
        // generic block-zone arrow keymap. Top-level blocks only — a STRICTLY
        // NARROWER gate than the copy button / language picker above: this field
        // walks the tree itself and descends only through the Document root, so
        // a blockquote- or list-nested fence is never collapsible.
        fencedCodeCollapseField,
        // Collapse long TOP-LEVEL blockquotes / callouts (>10 source lines): the same
        // reducer skeleton as fencedCodeCollapseField (cm/collapse/) with its own
        // invalidation policy (always a top-level re-walk — see the field header).
        // Display-only. Publishes to neither zone facet, for the reason given above.
        blockquoteCollapseField,
        // Keyboard path for both collapse bars: the fold keys collapse / expand the long
        // block at the caret first, then fall through to quollFoldKeymap's foldCode /
        // unfoldCode (Prec.high — see cm/collapse/collapse-keymap.ts).
        quollCollapseKeymap,
        // C6b: block widget for GFM tables. Publishes its range to
        // quollBlockReplaceZones so quollSyntaxReveal above drops inline
        // marks inside the widget; CodeMirror requires block widgets
        // come from a StateField, not a ViewPlugin.
        tableBlockField,
        // C7: block widget for standalone images. Same StateField pattern as
        // tableBlockField — publishes its range to quollBlockReplaceZones so
        // quollSyntaxReveal drops inline marks inside the widget and
        // blockZoneArrowKeymap (below) navigates across it. The src routes
        // through the render-gate: allowlisted → live <img>, non-allowlisted →
        // inert placeholder. img-src stays locked (CSP unchanged): relative
        // images load via webview-resource URIs already covered by cspSource;
        // remote (http(s)) pixels stay CSP-blocked pending the dedicated
        // remote-image PR.
        imageBlockField,
        quollResourceBaseUri.of(opts.resourceBaseUri ?? ""),
        // C8a: read-only block widget for a file-leading YAML frontmatter
        // fence. Detection is line-native (cm/frontmatter/detect.ts), not a
        // Lezer-tree walk — frontmatter is not a CommonMark construct. The
        // fence span is block-replaced and made atomic (caret skips it); the
        // table/image fields above are guarded to not emit inside its span.
        // Render-only → byte-identical round-trip. Click/caret-to-edit reveal
        // is the C8b layer; this slice does NOT contribute to
        // quollBlockReplaceZones (no reveal navigation).
        frontmatterBlockField,
        // C8b: Prec.high ArrowUp revealing the collapsed frontmatter block when
        // the caret would step up into it (the block is atomic when collapsed).
        // Reveal is stateful (an effect), so this is frontmatter-specific, not
        // the generic blockZoneArrowKeymap. Click-to-reveal is the widget's
        // mousedown; re-collapse on caret-leave is selection-driven.
        frontmatterRevealKeymap(),
        // C6b follow-up: Prec.high ArrowUp/Down intercept that lands the
        // caret on a block-zone's first/last source line instead of CM's
        // default atomic skip. Reads quollBlockReplaceZones (contributed by
        // tableBlockField + imageBlockField above). Generic over the facet.
        blockZoneArrowKeymap(),
        // Tab / Shift-Tab list indent: in a bullet/ordered/task ListItem, Tab
        // nests the item under its preceding sibling and Shift-Tab promotes it.
        // Outside a list (or in code) it is a no-op that still returns true, so
        // Tab never escapes to VS Code focus navigation. Prec.high so it wins
        // before CM's default. Edits raw source → normal edit-sync path.
        listIndentKeymap(),
        // Enter precedence story (one deliberate order, not registration luck).
        // Effective order highest→lowest: (1) list continuation, (2) fenced-code
        // auto-close [both Prec.highest, list registered first], (3) upstream markup
        // continuation [Prec.high], (4) CM default newline [Prec.default]. Both Quoll
        // handlers are promoted above upstream `markdownKeymap` Enter (mounted
        // Prec.high by quollMarkdownLanguage, registered first) because at equal
        // precedence upstream shadowed them: it returns true for bullet/ordered items
        // (stealing list renumber/exit — visible on non-sequential ordered runs) AND
        // for a fence opener whose caret sits on a `> ` / list PREFIX (it resolves to
        // the Blockquote/ListItem, not the FencedCode, so upstream continues the
        // markup and leaves the fence unclosed). Prec.highest fixes both.
        // Pinned by cm-enter-precedence.test.ts.
        //
        // Enter in a bullet/ordered/task list item continues the marker on the
        // next line; Enter on an empty marker line removes it (exiting the list);
        // ordered runs renumber to stay sequential. Registered BEFORE the
        // fenced-code Enter so a normal list line is handled here, while a fence
        // opener on a list marker line (`- ```\`) is deferred (caretInCode guard)
        // to fencedCodeEnterKeymap. It ALSO defers every blockquote-involved caret
        // (`- > q`, `> - x`) to the upstream handler, which preserves the `>`
        // context. Prec.highest; returns false for every non-owned caret so the
        // fence handler / upstream markup / default Enter still run. One
        // transaction → edit-sync path.
        listContinuationKeymap(),
        // Mod-l toggles the GFM task-list checkbox on the caret's (or
        // selected) line — the keyboard path for the checkbox, which the inline Decoration.replace
        // widget cannot provide (Chromium/VS Code does not Tab into it, so its
        // own Space/Enter handler is SR-cursor-only; see
        // task-checkbox-widget.ts / task-checkbox-command.ts). With the caret on
        // the line the source `[ ]` renders as editable text and this toggles it
        // through the normal edit-sync pipeline. Prec.high; returns false off a
        // task line so Mod-l passes through everywhere else.
        quollTaskCheckboxKeymap(),
        // Enter on an unclosed ```-fence opener auto-inserts a matching closing
        // fence and lands the caret on the empty body line between the two, so a
        // fence typed mid-document no longer reflows every following line into
        // code until EOF. Prec.highest (see the precedence story above) so it wins
        // over the upstream markup Enter even when the caret sits on a `> ` / list
        // prefix before the fence (where upstream would otherwise continue the
        // markup); it returns false for every non-trigger (inline code / inside-block
        // / already-closed) so the default newline still runs. One ordinary
        // transaction → normal edit-sync path, byte-identical round-trip.
        fencedCodeEnterKeymap(),
        // Register AFTER quollSyntaxReveal so the reveal decoration build
        // precedes mousedown handling on the same update — the click path
        // reads syntaxTree to resolve the position to a Link node and
        // benefits from any decorations the reveal already arbitrated.
        quollLinkClickHandler(getHost()),
        // Give links first refusal on Mod-Enter, matching mouse activation.
        quollLinkKeymap(getHost()),
        // Pointer + AT activation handlers for the workspace-relative code-
        // reference affordance (`src/foo.ts:42` inside inline code). One
        // domEventHandlers registration serves two of the three triggers: a
        // `mousedown` (real mouse) and a `click` gated on `detail === 0` (an
        // assistive-tech synthesized activation of the role="link" span; the
        // detail gate avoids double-posting with mousedown). Coexists with
        // quollLinkClickHandler above: a plain code reference resolves no Link
        // (that handler returns false) and this handler consumes it; a code
        // reference NESTED in a link (`` [`x`](y.md) ``) is deferred by this
        // handler's own Link-ancestor guard, so the link handler still wins.
        quollCodeRefClickHandler(getHost()),
        // Third trigger — the keyboard caret command: Mod-Enter opens the
        // reference the caret is inside, routed through the same untrusted
        // open-code-reference sink. Prec.high inside the keymap; returns false
        // off a reference so CM's default Mod-Enter still runs. (See
        // code-ref-handlers.ts for the three-trigger sink; the mark span is not
        // Tab-focusable, so this command is the keyboard path.)
        quollCodeRefKeymap(getHost()),
        // Provide the link opener read by the readonly table widget's
        // modifier-click path (cm/table/table-widget.ts) — the same
        // openLinkTarget dispatcher quollLinkClickHandler uses. The widget is
        // built inside a StateField and cannot be injected at construction, so
        // it reads this facet at click time. Forgetting it falls back to the
        // facet's `() => false` default → table links only move the caret.
        quollTableLinkOpener(getHost()),
        // Provide the update-config and reset-config sinks read by the outline settings popover
        // (cm/outline/settings-popover.ts) — same injected-facet pattern (the
        // popover lives in a ViewPlugin and reads them at click time).
        // Forgetting it falls back to the no-op default → settings clicks do nothing.
        quollUpdateConfigSink.of(updateConfigSinkFor(getHost())),
        quollResetConfigSink.of(resetConfigSinkFor(getHost())),
        // Cmd+Option+K → Claude Code handoff; Cmd+J → Codex handoff. One
        // Prec.high keymap (see cm/context-handoff.ts) scoped to CM focus — no
        // package.json keybinding. Cmd+Option+K never collides with Claude's
        // editorTextFocus binding; Cmd+J is claimed here before the workbench
        // togglePanel (verified in smoke; fallback stopPropagation → Mod-Alt-j).
        // Flushes the pending debounced Edit and waits for the host to hold the
        // view's text before posting, so the handoff never ships pre-keystroke
        // content or line refs; when the text will not get there nothing is
        // posted and the shell is told (onHandoffSynced).
        quollContextHandoffKeymap(getHost(), async () => {
          // flushIfIdle (single-flight-respecting), NOT the teardown flush: the
          // panel stays alive, and a force-post could be reseed-clobbered.
          sync.flushIfIdle();
          const outcome = await sync.awaitSettled(HANDOFF_SETTLE_TIMEOUT_MS);
          if (outcome === "cancelled") {
            return false; // teardown: nobody left to tell
          }
          const synced = outcome === "settled";
          // A failed NOTICE must not change the verdict: the sync check passed
          // or it did not, whatever the shell made of being told.
          try {
            opts.onHandoffSynced?.(synced);
          } catch (err) {
            console.error("[quoll] onHandoffSynced threw", err);
          }
          return synced;
        }),
        // Document outline navigator: a webview-native overlay panel (toggle
        // button + Mod-Alt-o) listing the doc's headings; clicking one
        // dispatches a selection-only jump (byte-preserving) and focuses the
        // editor. View-only; rebuild is gated on the panel being open AND
        // debounced so the keystroke path is untouched. Present in read-only
        // mode too (navigation, not editing).
        quollOutline(),
        // Editor-preset settings: the field holds the 4 preset ids (default =
        // today's rendering); editorPrefsApply writes them as CSS vars on
        // view.dom. Driven by the host's editor-config push via setEditorPrefs
        // (last-write-wins over the single FIFO channel).
        editorPrefsField,
        editorPrefsApply(),
        // Quoll → text-editor switch: a top-right overlay button + the
        // ⌘⌥E / Ctrl+Alt+E chord, both posting `switch-to-text`. Pure side channel
        // (no CM change, no write-lock); the host reopens the document in the
        // built-in text editor and re-applies the caret. Present in read-only
        // mode too (navigation).
        switchLock,
        hostLock,
        quollSwitchEditor(requestSwitch),
        // Floating-toolbar scroll-hide: one shared scroll-direction observer on
        // view.scrollDOM stamps `.quoll-chrome-hidden` on the .quoll-editor host
        // so BOTH toggles above + the outline panel slide off the top edge on
        // scroll-down and return on scroll-up / at the top. Display-only chrome
        // (no CM change, no write-lock); the two toggle ViewPlugins are untouched.
        quollFloatingToolbarScroll(),
        // Visible-edge scroll/viewport recovery: when the webview is hidden and
        // re-shown (editor switch, ⌘⌥K handoff) CM's first measure can run
        // mid-reflow with the pinned outline, losing the scroll anchor and
        // leaving a viewport-sized .cm-gap over the visible area until the user
        // scrolls. The plugin keeps a rolling scroll snapshot (frozen across the
        // hidden window, mapped through doc changes) and restores + re-measures
        // once post-visible geometry settles. Display-only (no doc change, no
        // write-lock). Companion PAINT-side fix: the !important flex-basis in
        // cm/theme.ts (PR #199).
        // onCapture: view-state persistence records its scroll pair from the
        // recovery's rolling capture, so it inherits the freeze rules (hidden,
        // mid-reflow and teardown geometry are never captured).
        quollVisibleEdgeRecovery({ onCapture: viewState.onCapture }),
        viewState.extension,
        // One owner arbitrates clipboard text, HTML and Files through settlement.
        clipboardPaste.extension,
        EditorView.lineWrapping,
        // The document's EOL — NOT EditorState.lineSeparator. Providing that facet
        // replaces CodeMirror's default insert splitter (/\r\n?|\n/) with a literal
        // split, so a bare \n in a CRLF document (or a \r\n in an LF one) survives
        // inside a line's text and doc.lines never advances. cm/seed.ts's
        // quollDocumentEol carries the full argument and the roster of Quoll and
        // CodeMirror paths that broke. The Compartment is what makes the EOL move
        // WITH the document: it is reconfigured inside the reseed transaction, so
        // both are installed by the same state commit even if that dispatch later
        // throws from its DOM phase.
        docEolComp.of(quollDocumentEol.of("\n")),
        // No clipboardOutputFilter: copy / cut / drag-out carry LF whatever the
        // document's EOL. CM recognises its own linewise copy by comparing the
        // LF-normalised paste with the string it copied, so a CRLF clipboard broke
        // multi-cursor line copy → paste.
        // Read-only, the content DOM is not focusable, so the editor would have no tab stop:
        // no keyboard scrolling, and no way to reach a widget button (a collapse bar) that is
        // not drawn yet. The scroller is the tab stop there. CodeMirror creates it with
        // tabIndex -1 and has no facet for its attributes. Editable, the content is the tab
        // stop, so the scroller stays out of the order.
        // Tab from the scroller goes to the first control on screen: native Tab takes the
        // first in DOM order, which can be one CodeMirror drew above the scrollport, and
        // scrolls back to it. "On screen" means a non-empty box that overlaps the scrollport
        // both ways; a control cut by an edge is scrolled whole into view after it takes
        // focus (a no-op for a control that is already whole). With none on screen, native
        // Tab proceeds.
        ViewPlugin.define((view) => {
          const scroller = view.scrollDOM;
          const sync = () => {
            scroller.tabIndex = view.state.facet(EditorView.editable) ? -1 : 0;
          };
          const tabToOnScreen = (event: KeyboardEvent) => {
            if (
              event.target !== scroller ||
              event.key !== "Tab" ||
              event.shiftKey ||
              event.ctrlKey ||
              event.altKey ||
              event.metaKey ||
              view.state.facet(EditorView.editable)
            ) {
              return;
            }
            const port = scroller.getBoundingClientRect();
            for (const el of scroller.querySelectorAll<HTMLElement>(
              "button, a[href], input, select, textarea, [tabindex]"
            )) {
              const box = el.getBoundingClientRect();
              if (
                el.tabIndex < 0 ||
                box.width <= 0 ||
                box.height <= 0 ||
                box.bottom <= port.top ||
                box.top >= port.bottom ||
                box.right <= port.left ||
                box.left >= port.right
              ) {
                continue;
              }
              el.focus({ preventScroll: true });
              // focus() is a no-op on a disabled or hidden control: try the next one.
              if (view.root.activeElement === el) {
                el.scrollIntoView({ block: "nearest", inline: "nearest" });
                event.preventDefault();
                return;
              }
            }
          };
          sync();
          scroller.addEventListener("keydown", tabToOnScreen);
          return {
            update(u) {
              if (u.startState.facet(EditorView.editable) !== u.state.facet(EditorView.editable)) {
                sync();
                // Write access restored while the scroller holds focus (the read-only tab
                // stop, or a click there): it has just left the tab order, and keys would
                // miss the content. Hand focus to the content. Deferred: focusing runs
                // CodeMirror's focus handling, which must not dispatch inside this update.
                if (u.state.facet(EditorView.editable) && view.root.activeElement === scroller) {
                  queueMicrotask(() => {
                    if (
                      view.state.facet(EditorView.editable) &&
                      view.root.activeElement === scroller
                    ) {
                      view.focus();
                    }
                  });
                }
              }
            },
            destroy() {
              scroller.removeEventListener("keydown", tabToOnScreen);
            },
          };
        }),
        editableComp.of([
          EditorView.editable.of(initialCanWrite),
          EditorState.readOnly.of(!initialCanWrite),
        ]),
        EditorView.updateListener.of((u) => {
          const updateStart = QUOLL_PERF ? perfNow() : 0;
          // Caret handoff: report the caret on any selection change (debounced —
          // see scheduleCaretReport). Suppressed during host seeds (`seeding` —
          // the reseed restores a selection, not a user move) and during
          // applyRemoteCaret (`applyingRemoteCaret` — the just-applied caret must
          // not echo back). `selectionSet` covers both pure caret moves and
          // typing (a doc change moves the caret too).
          if (u.selectionSet && !seeding && !applyingRemoteCaret) {
            scheduleCaretReport(selectionToCaret(u.state), selectionCharCount(u.state));
          }
          if (QUOLL_PERF) {
            perfRecord("webview:update-listener", perfNow() - updateStart);
          }
        }),
      ],
    }),
  });
  if (QUOLL_PERF) {
    perfRecord("webview:view-create", perfNow() - viewCreateStart);
  }

  function setReadOnlyClass(canWrite: boolean): void {
    mount.classList.toggle("read-only", !canWrite);
  }

  // The ONE way host-supplied text replaces the view's text. Two callers share
  // it so they cannot drift: `applyDocument` (a host Document, which also carries
  // the docEol + editable compartment effects) and edit-sync's `showHeld` (the
  // view is brought forward to bytes this webview still holds un-acked).
  //   - `insertText === null` means "leave the text alone" — the caller decided
  //     not to reseed (applyDocument's fold and not-ahead arms); only `effects`
  //     ride the dispatch.
  //   - The dispatch is skipped only when there is NOTHING to say: no text
  //     change AND no effects. applyDocument always passes its compartment
  //     effects, so its dispatch stays unconditional.
  //   - ORDER: dispatch inside the `seeding` guard → guard released →
  //     `afterDispatch` → fold reconcile. `afterDispatch` runs OUTSIDE the guard
  //     on purpose: it is where applyDocument hands the snapshot to edit-sync, and
  //     a throw from it must not be able to strand `seeding`.
  // A function DECLARATION (hoisted): `showHeld` is wired into createEditSync
  // above, before `view` exists. That is sound because it is only ever invoked
  // later, from a drain.
  function replaceViewText(
    insertText: Text | null,
    effects: readonly StateEffect<unknown>[],
    afterDispatch?: () => void
  ): void {
    // Read the inserted Text's length for the selection clamp WITHOUT depending
    // on a post-dispatch state read — selection is applied in resulting-doc
    // coords inside this single transaction. A split Text's length is what
    // view.state.doc.length will be after the change lands — the LF-internal
    // UTF-16 code unit count (the split strips a CRLF's \r), which is exactly
    // what CM selection positions are measured in. Do NOT substitute the host
    // string's length here; see cm/seed.ts for the byte rationale.
    const newDocLength = insertText !== null ? insertText.length : view.state.doc.length;
    // Computed BEFORE dispatch (needs the PRE-change view.state.doc — see
    // computeReseedChange's CRLF note). Reused below, post-dispatch, to derive the edited
    // span in POST-change coordinates for reconcileReseedFolds's orphan gate.
    const computedChange =
      insertText !== null ? computeReseedChange(view.state.doc, insertText) : null;
    // An EMPTY change (from === to AND no insert) means the two docs are
    // content-identical — an EOL-only switch on a multi-line document. Treat it
    // as no reseed at all: only the compartments are reconfigured, so the
    // selection (secondary ranges included) and the folds are left untouched.
    const reseedChange =
      computedChange !== null &&
      (computedChange.from !== computedChange.to || computedChange.insert.length > 0)
        ? computedChange
        : null;
    // Capture BEFORE the reseed. A text-replacing call replaces ONE minimal
    // span (computeReseedChange above, not a wholesale `0..doc.length`
    // replace), but CodeMirror's default selection mapping still collapses a
    // cursor that sits INSIDE the deleted span to that span's start — which
    // is exactly where the accept-mid-typing race puts it. We re-set the
    // caret in the SAME transaction below, clamped to the new doc bounds,
    // so typing through an accept boundary keeps the edit point — and the
    // atomic doc+editable contract (test "l") still holds because it is
    // one dispatch.
    const prevMain = reseedChange !== null ? view.state.selection.main : undefined;
    if (reseedChange !== null || effects.length > 0) {
      seeding = true;
      try {
        view.dispatch({
          // Host seeds are document-level snapshots, not user actions —
          // exclude them from undo history. hostDocumentReseed lets the
          // frontmatter state machine distinguish a reseed from user edits
          // (and from other addToHistory=false transactions).
          annotations: [Transaction.addToHistory.of(false), hostDocumentReseed.of(true)],
          effects,
          ...(reseedChange !== null
            ? {
                // Minimal single-span change (not a wholesale {0, doc.length}
                // replace): CM maps every foldState range through the change, and
                // a whole-doc delete drops them ALL — any external touch would
                // spring the document open. computeReseedChange trims the common
                // prefix/suffix so foldState ranges outside the real edit survive.
                // Operands are CM Text in LF-internal coords (view.state.doc, not
                // the sliceDoc() render) — see computeReseedChange's CRLF note. insertText
                // stays the pre-split snapshot Text (also feeds newDocLength).
                changes: reseedChange,
              }
            : {}),
          // Restore ONLY the main range, clamped to new doc bounds.
          // Multi-cursor users mid-accept-race are vanishingly rare in a
          // markdown editor — KISS over collapse-prevention. Without
          // this, CM's default change-mapping moves a cursor inside the
          // replaced span to the start of that span.
          ...(prevMain !== undefined
            ? {
                selection: {
                  anchor: Math.min(prevMain.anchor, newDocLength),
                  head: Math.min(prevMain.head, newDocLength),
                },
              }
            : {}),
        });
      } finally {
        // try/finally: if dispatch throws, seeding must NOT stay stuck
        // true — a stuck guard permanently suppresses noteLocalChange's
        // hand-off of local edits to edit-sync.
        seeding = false;
      }
    }
    afterDispatch?.();
    // Reconcile native folds that the minimal-span reseed REMAPPED. The diff maps
    // overlapping folds through the change (preserving them — PR #292), but an
    // external insert INTO a collapsed section can widen a mapped fold to swallow a
    // newly-inserted sibling heading, hiding it until the user unfolds; and an edit
    // that strips a folded heading's OWN marker can orphan its fold entirely (no
    // canonical range left to clamp to). Only meaningful when the reseed actually
    // changed the document (reseedChange !== null). This is a SEPARATE, display-only
    // dispatch carrying NO `changes` — byte-identical round-trip, and a no-op for
    // dispatchTransactions' doc-identity-gated edit-sync — so it behaves exactly like a
    // user fold/unfold (hence NOT annotated as a hostDocumentReseed; it rewrites no
    // document bytes). addToHistory.of(false) keeps the clamp out of undo.
    // reconcileReseedFolds self-guards on a complete parse tree. The edited-span
    // argument is in POST-change coordinates (reseedChange.from is unaffected by its
    // own edit; the edit's far end shifts to reseedChange.from + insert.length) —
    // reconcileReseedFolds uses it to gate the orphan-release path to folds whose OWN
    // line OR span the reseed actually touched, per its JSDoc.
    //
    // An EMPTY change never reaches here (reseedChange is null for it, above).
    // That is load-bearing, not just an optimisation: the orphan gate's span
    // test is boundary-inclusive, so a zero-width edited span sitting on a
    // fold's boundary would otherwise (mis)count as touching it and spring a
    // still-valid fold open (pinned by (r5)).
    if (
      reseedChange !== null &&
      // Only reconcile — and only pay for the forced parse — when there are active
      // folds to reconcile. Folding is opt-in, so the overwhelming majority of
      // reseeds have no folds and nothing to clamp; skipping keeps the whole-doc
      // parse off the common no-fold reseed path (Codex review). foldedRanges is
      // O(folds), cheap.
      foldedRanges(view.state).size > 0
    ) {
      // Force ONE bounded complete parse so reconcileReseedFolds' foldable() /
      // heading walk read the WHOLE tree even when the reseed's bounded apply
      // parse left the frontier incomplete (large / just-opened doc). forceParsing
      // — NOT a bare ensureSyntaxTree — is required: its public contract is to
      // force a bounded parse AND make the completed tree visible to
      // syntaxTree(view.state) (which foldable() reads); a bare ensureSyntaxTree
      // advances the parse context but leaves syntaxTree(state) stale (it would
      // even report syntaxTreeAvailable === true while foldable still reads the old
      // tree). Reseed is not a keystroke path, so this one-shot parse is acceptable
      // (mirrors cm/outline/outline-panel.ts); an already-parsed doc returns
      // instantly with no added parse or dispatch. We call reconcileReseedFolds
      // even if forceParsing returns false (budget exhausted on a pathological
      // multi-MB doc): its own syntaxTreeAvailable guard makes that a safe no-op
      // that leaves the mapped fold untouched (the pre-existing accepted
      // behaviour), and NOT gating here leaves room for a future retry/publication
      // path. See .claude/docs/LEARNING.md.
      const parsed = forceParsing(view, view.state.doc.length, RECONCILE_PARSE_BUDGET_MS);
      if (!parsed) {
        // Dev-diagnostic (webview devtools only, never user-facing): the forced
        // parse hit its budget on a pathological doc, so reconcileReseedFolds
        // below will bail on its own syntaxTreeAvailable guard and any stale
        // over-wide fold stays unreconciled (recoverable by unfolding — the
        // Done-when's accepted no-op path). Logged so a future "inserted section
        // stayed hidden behind a stale fold on a huge file" report can be
        // correlated to this budget-miss path. Mirrors the recoverable-
        // degradation console.warn convention in cm/image/*.
        console.warn(
          "[quoll] reconcileReseedFolds: forced parse hit its budget; fold reconciliation skipped (a stale fold, if any, is left unreconciled)"
        );
      }
      const foldEffects = reconcileReseedFolds(view.state, {
        from: reseedChange.from,
        to: reseedChange.from + reseedChange.insert.length,
      });
      if (foldEffects.length > 0) {
        view.dispatch({
          annotations: [Transaction.addToHistory.of(false)],
          effects: foldEffects,
        });
      }
    }
  }

  // Focus recovery on reactivation. A plain reveal posts no caret-apply (the
  // host only sends one for a real text-editor → Quoll handoff), so the
  // view.focus() inside applyRemoteCaret no longer runs then. When the window
  // regains focus — or the webview becomes visible in a window that already
  // has it — and focus is stranded on <body>, give it back to the editor.
  // Never steal it from a focused control (outline, search, a widget input).
  // `view.focus()` uses preventScroll, so the viewport stays put.
  const refocusIfStranded = (): void => {
    if (disposed) {
      return;
    }
    const active = document.activeElement;
    if (active === null || active === document.body) {
      view.focus();
    }
  };
  const onVisibleRefocus = (): void => {
    if (document.visibilityState === "visible" && document.hasFocus()) {
      refocusIfStranded();
    }
  };
  window.addEventListener("focus", refocusIfStranded);
  document.addEventListener("visibilitychange", onVisibleRefocus);

  return {
    applyDocument(snapshot) {
      const { content, eol, canWrite } = snapshot;
      // Cancel a scheduled flush BEFORE writing the snapshot so a pending
      // debounced Edit cannot post the host's own bytes back — this also
      // captures an in-window keystroke into the buffer so it survives
      // the reseed and replays on the ack.
      sync.cancelPendingFlush();
      // Read BEFORE the reseed dispatch, so it must see the OLD EOL — it does,
      // because docEolComp is reconfigured inside that dispatch. The SAME
      // serializer edit-sync's getDoc uses, so this comparison and edit-sync's
      // buffers cannot disagree about what the document's bytes are.
      const liveDoc = serializeForHost();
      const aheadOfHost = liveDoc !== content;
      // ok-ack fold (update-loop guard — ARCHITECTURE.md §3/§5/§7). A host
      // Document that differs from the view is NOT necessarily a divergence: it
      // may be the ack of an Edit the user has since typed past, a stale repost,
      // a refusal of the Edit in flight, or a Document produced before the host
      // judged it. Reseeding on any of them would
      // visibly REWIND the newer keystrokes, and a keystroke typed from the
      // rewound view would fork off bytes edit-sync still holds and lose them.
      // So the question asked is about the VIEW: while it shows the newest bytes
      // edit-sync holds un-acked, fold the Document into version bookkeeping
      // only — skip the visible content replace — and let the drain on the
      // reducer commit carry the held bytes forward.
      // Gated on canWrite: a readonly Document always reseeds to the host's
      // bytes. A buffer held from before the flip survives in edit-sync; on a
      // re-grant its drain brings the view forward again (`showHeld`) and
      // replays it.
      //
      // `viewHoldsUnackedEdit` answers view-shows-held-bytes AND identity-lineage
      // continuity in ONE call, with the incoming Document BEFORE it is recorded
      // (hence the call sits above `onHostSnapshot`). Both halves are
      // load-bearing: holding bytes alone does not make them still ours to
      // carry — when another writer lands, the host reports a foreign epoch
      // advance (or a new generation after a host restart), and edit-sync then
      // DROPS the replay buffer for exactly that pair. Folding there would leave
      // the ahead-of-host keystrokes on screen with nothing left to post them:
      // they look saved, are not, and resurface on the next keystroke as bytes
      // the host already superseded. Display and replay must obey one rule — see
      // `supersedesIdentity` in cm/edit-sync.ts. (Foreign bytes that arrive
      // WITHOUT an epoch advance are recognised there by content; the drain
      // comment states what that cannot see.)
      const heldOnLeadingLineage = aheadOfHost && sync.viewHoldsUnackedEdit(liveDoc, snapshot);
      const foldsOkAck = heldOnLeadingLineage && canWrite;
      const needsReseed = aheadOfHost && !foldsOkAck;
      // Decide HERE whether the text is replaced at all; `replaceViewText` owns
      // how. `null` (the fold and the not-ahead arms) leaves the text alone, and
      // the dispatch then carries the compartment effects only.
      // splitToCmText, not `content` itself: CM positions are LF-internal UTF-16
      // code units (see cm/seed.ts for the byte rationale).
      const insertText = needsReseed ? splitToCmText(content) : null;
      // Assigned by the callback below, which `replaceViewText` runs on every
      // arm. The initial value is never returned: a throwing dispatch (or a
      // throwing callback) propagates out of applyDocument, so the shell never
      // dispatches the `document` action and `editInFlight` is left as it was.
      let editPending = false;
      replaceViewText(
        insertText,
        [
          // The host's `eol`, never inferred from `content`. UNCONDITIONAL
          // (fold or reseed alike): on a no-newline document the bytes are
          // identical under either EOL, so an EOL-only switch there is not
          // `aheadOfHost` and this effect is the only thing that installs it.
          docEolComp.reconfigure(quollDocumentEol.of(eol)),
          editableComp.reconfigure([
            EditorView.editable.of(canWrite),
            EditorState.readOnly.of(!canWrite),
          ]),
        ],
        () => {
          // Runs on EVERY arm, after the dispatch released `seeding` and before
          // the fold reconcile: edit-sync records the pair and judges the
          // in-flight Edit against the Document, then the readonly class
          // follows the capability the dispatch just installed.
          editPending = sync.onHostSnapshot(snapshot);
          setReadOnlyClass(canWrite);
        }
      );
      return editPending;
    },
    isIdentityTransition(externalEpoch, epochGeneration) {
      return sync.isIdentityTransition(externalEpoch, epochGeneration);
    },
    resolveImageWrite(requestId, relativePath) {
      clipboardPaste.resolve(requestId, relativePath);
    },
    resolveDirectoryListing(requestId, entries) {
      pathCompletion.resolve(requestId, entries);
    },
    async flushForSave() {
      // flushIfIdle (single-flight-respecting), NOT the teardown flush: the panel
      // stays alive, and a force-post could be reseed-clobbered.
      // A throw (awaitSettled rejects if getDoc throws) still answers: the
      // webview is alive, so the host must not wait out its own timeout.
      try {
        sync.flushIfIdle();
        return (await sync.awaitSettled(SAVE_SETTLE_TIMEOUT_MS)) !== "cancelled";
      } catch (err) {
        console.error("[quoll] save flush failed", err);
        return true;
      }
    },
    setLintGutter(enabled) {
      // Same-value no-op guard. The host posts editor-config at BOTH eager-seed
      // and `ready` (so delivery survives whichever handshake wins), and again
      // on every relevant onDidChangeConfiguration — without this guard each
      // duplicate would reconfigure the compartment and churn the gutter DOM.
      // Ordering correctness across the duplicates rests on the single FIFO
      // host->webview channel + the host always reading LIVE config at post
      // time, so the last post carries the newest value and wins — no
      // version/sequence field is needed for a boolean display pref (Codex
      // review finding 4).
      if (enabled === lintGutterEnabled) {
        return;
      }
      lintGutterEnabled = enabled;
      view.dispatch({
        effects: lintGutterCompartment.reconfigure(enabled ? lintGutterExtension : []),
      });
    },
    setProseLint(enabled) {
      // Same-value guard lives ONLY here (dispatch-skip): the compute plugin
      // re-schedules purely on the facet value CHANGING, so a guarded no-op simply
      // never dispatches — no need to re-check the value downstream. Mirrors the
      // gutter's guard; the host posts editor-config at eager-seed + `ready` + on
      // every relevant config change, so duplicates must not churn the compartment.
      if (enabled === proseLintOn) {
        return;
      }
      proseLintOn = enabled;
      view.dispatch({
        effects: proseLintCompartment.reconfigure(proseLintEnabled.of(enabled)),
      });
    },
    setSpellcheck(enabled) {
      // Same-value no-op guard, mirroring setLintGutter: the host posts
      // editor-config at eager-seed AND `ready` (plus every relevant config
      // change), so a duplicate must not churn the compartment / re-render the
      // contenteditable attribute. Last-write-wins over the single FIFO channel.
      if (enabled === spellcheckEnabled) {
        return;
      }
      spellcheckEnabled = enabled;
      view.dispatch({
        effects: spellcheckCompartment.reconfigure(spellcheckAttrs(enabled)),
      });
    },
    setEditorPrefs(prefs) {
      // No same-value guard — a same-value push is the signal that clears the
      // popover's pending row (override / host-failure branches re-push the
      // unchanged snapshot). Fresh object each time ⇒ field identity changes ⇒
      // outline update() runs syncFromState(). Idempotent applier, no ping-pong.
      view.dispatch({ effects: setEditorPrefsEffect.of(prefs) });
    },
    pastePlain(text) {
      clipboardPaste.pastePlain(view, text);
    },
    runFormatCommand(action) {
      runInlineFormat(view, action);
    },
    runFormatDocument() {
      return runFormatDocument(view);
    },
    applyRemoteCaret(caret) {
      // The handoff caret is the user's intent: a view-state restore that has
      // not landed yet must not override it. If this cancels a restore whose
      // correction may not have scrolled yet, nothing else will bring the view
      // to the caret, so it is revealed below even when already in place.
      const cancelledRestore = viewState.markInteracted();
      // The host-supplied caret supersedes any caret still waiting to be
      // reported (e.g. a view-state restore's selection dispatched just before
      // the switch caret-apply). Its delayed report would overwrite the host's
      // lastKnownCaret with the stale position. Dropped on the alreadyThere
      // path too: the host already holds this caret.
      cancelCaretReport();
      const anchor = applyCaret(view.state.doc, caret);
      // Same-position no-op guard: if the caret is already there (an empty
      // selection at that point), skip the dispatch (avoids a redundant scroll +
      // a suppressed-but-pointless cycle). A range is always collapsed, even one
      // whose head equals the point: the host posts caret-apply only for a real
      // text-editor → Quoll handoff (a plain reveal posts none and keeps the
      // range), and a kept range would be replaced by the next keystroke.
      // Focus is NOT gated on this — see below.
      const alreadyThere =
        view.state.selection.main.empty && view.state.selection.main.head === anchor;
      applyingRemoteCaret = true;
      try {
        // Paint the caret. CodeMirror only draws the cursor while the view is
        // focused (`.cm-focused`; @codemirror/view hides `.cm-cursor` otherwise).
        // This is the reverse editor-switch handoff: the host posts caret-apply
        // while the webview iframe owns focus but CM's contenteditable does not,
        // so without an explicit focus the carried caret is set-but-invisible
        // ("caret not shown after switching to Quoll"). Focus even when the
        // position is unchanged, so the caret still becomes visible.
        //
        // Gate on document.hasFocus(): the active-edge caret-apply fires when the
        // host panel flips active after a text-editor handoff, and "active" is
        // "active editor of the active group" — NOT DOM focus. Some reactivations happen while the user's
        // focus is deliberately elsewhere (the ⌘⌥K reveal-for-mention cleanup
        // closes its temp text tab and re-activates this panel while focus is on
        // the Claude composer), and focusing unconditionally would steal
        // keystrokes into the document. When this webview already owns focus (the
        // deliberate text→Quoll switch this fix targets) document.hasFocus() is
        // true, so the caret is painted exactly when it should be.
        //
        // `focus()` uses preventScroll and posts no transaction, so it neither
        // scrolls nor echoes a caret-report; kept inside the suppression window
        // defensively so any focus-driven selection sync cannot bounce back.
        if (document.hasFocus()) {
          view.focus();
        }
        if (!alreadyThere) {
          // Selection-only dispatch (no `changes`) → docChanged is false, so the
          // edit-sync path is never touched and no Edit is posted. scrollIntoView
          // brings the carried caret into view, matching the text-editor side's
          // revealRange. Pattern mirrors block-zone-arrow-keymap's caret dispatch.
          view.dispatch({ selection: { anchor }, scrollIntoView: true });
        } else if (cancelledRestore) {
          // Same position (an unchanged text → Quoll round trip): reveal only;
          // the caret is already exactly there.
          view.dispatch({ effects: EditorView.scrollIntoView(anchor) });
        }
      } finally {
        // try/finally so a throw cannot leave the flag stuck true (which would
        // permanently suppress caret-report) — same discipline as `seeding`.
        applyingRemoteCaret = false;
      }
    },
    applyViewState(state) {
      viewState.receive(view, state);
    },
    noteDocumentApplied() {
      viewState.documentApplied(view);
    },
    requestSwitch,
    abortSwitch,
    onReducerCommit(editInFlight) {
      const { hostLost } = opts.getState();
      if (view.state.field(hostLock) !== hostLost) {
        view.dispatch({ effects: setHostLock.of(hostLost) });
        if (!hostLost) {
          // The pause banner is gone, and its button may have had the focus.
          onVisibleRefocus();
        }
      }
      sync.onReducerCommit(editInFlight);
    },
    flushPending() {
      sync.flush();
      flushCaretReport();
      viewState.flush();
    },
    focus: () => view.focus(),
    currentText: serializeForHost,
    unsavedTexts: () => sync.unsavedTexts(),
    dispose() {
      disposed = true;
      window.removeEventListener("focus", refocusIfStranded);
      document.removeEventListener("visibilitychange", onVisibleRefocus);
      pathCompletion.dispose();
      // Cancel the pending debounced flush BEFORE tearing the view down.
      // A timer that fires after destroy would call getDoc() through a
      // destroyed view; the empty-string Edit it would post must never
      // ship.
      sync.cancelPendingFlush();
      // A handoff still waiting on an ack must not wake up against a destroyed
      // view: cancelPendingFlush stops the debounce, not the waiters.
      sync.cancelSettleWaits();
      // Drop a pending caret post too — the teardown-signal flush already
      // delivered the final caret while the transport was live; canceling
      // prevents a stray post from a timer outliving the destroyed view.
      cancelCaretReport();
      // try/finally so mount.remove() runs even if view.destroy() throws.
      // Without this, a destroy-time throw would leak the
      // <div class="quoll-editor"> in the DOM and the next mountEditor in
      // a test would double-mount.
      try {
        view.destroy();
      } finally {
        mount.remove();
      }
    },
  };
}
