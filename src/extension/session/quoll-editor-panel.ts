// Custom editor provider for *.md files.
//
// The host-session STATE MACHINE — write-lock ordering, resync rules,
// and applyEdit settlement — lives in the
// pure reducer `src/extension/session/host-session-core.ts`. This file is the VS
// Code wiring around it: it snapshots live VS Code inputs
// (`document.version`, `canWriteNow()`, canonical text, theme) into core
// EVENTS, runs the returned EFFECTS as real side effects, and feeds async
// outcomes (applyEdit settlement and write recovery) back into
// the core via a queued, non-recursive `dispatch`. See host-session-core.ts
// for the transition table; the rationale below covers only why each piece
// of VS Code wiring is shaped the way it is.
//
//   - `disposed` (local) — set on webviewPanel.onDidDispose. Every async
//     continuation (the applyEdit `.then` arms, listener
//     callbacks) checks it synchronously before touching the webview, so a
//     dispose that races with an in-flight Promise does not postMessage on a
//     disposed webview and unhandled-reject. The core also tracks a
//     `disposed` STATE as the decision authority; this local short-circuits
//     effect delivery (the two are kept in lockstep by onDidDispose).
//
// Hidden-webview resync: webviewPanel.onDidChangeViewState fires when the
// panel transitions between visible / hidden / focused. While the panel is
// visible, EVERY view-state event dispatches `viewStateVisible` (not just the
// hidden→visible edge), so the core reposts the authoritative Document (unless
// the host write lock is held, when it posts nothing). That covers edits made
// via the default text editor while the rich editor was hidden, and the resync
// when focus moves between split editors. The full post is deliberate
// (LEARNING.md "viewStateVisible の full post"; `host-session-core.ts`
// viewStateVisible arm).

import type {
  CancellationToken,
  CustomTextEditorProvider,
  Event,
  ExtensionContext,
  TextDocument,
  Webview,
  WebviewPanel,
} from "vscode";
import {
  ConfigurationTarget,
  Disposable,
  languages,
  StatusBarAlignment,
  TabInputText,
  TabInputTextDiff,
  Uri,
  window,
  workspace,
} from "vscode";

import { perfReport } from "../../shared/perf.js";
import {
  buildAliveMessage,
  buildKeptTextDoneMessage,
  buildSaveFlushMessage,
  buildSwitchAbortedMessage,
  buildSwitchCommandMessage,
  buildViewStateRestoreMessage,
  isWebviewToHost,
} from "../../shared/protocol.js";
import { clearActivePanelPost, setActivePanelPost } from "../commands/active-panel.js";
import { createConfigRequestQueue } from "../config/config-request-queue.js";
import { createEditorConfigWiring } from "../config/editor-config-wiring.js";
import {
  isRelevantConfigChange,
  readEditorPref,
  readEditorPrefs,
} from "../config/editor-prefs-config.js";
import { type HandleResetConfigDeps, handleResetConfig } from "../config/handle-reset-config.js";
import { handleUpdateConfig } from "../config/handle-update-config.js";
import { createThemeSyncWiring } from "../config/theme-sync-wiring.js";
import { createDiskConflictWiring } from "../conflict/disk-conflict-wiring.js";
import { createDocumentWriteAdapter } from "../document-write/vscode-write-adapter.js";
import { getNonce } from "../get-nonce.js";
import { createCaretHandoffWiring } from "../handoff/caret-handoff-wiring.js";
import { createContextHandoffWiring } from "../handoff/context-handoff-wiring.js";
import { takeSwitchCaret } from "../handoff/editor-switch-caret.js";
import { createRevealCaretSuppression } from "../handoff/reveal-caret-suppression.js";
import { createImageWriteWiring } from "../image/image-write-wiring.js";
import { isRegularFile, openInDefaultEditor } from "../links/default-editor.js";
import { handleListDirectory } from "../links/handle-list-directory.js";
import { handleOpenCodeReference } from "../links/handle-open-code-reference.js";
import { handleOpenExternal } from "../links/handle-open-external.js";
import { handleOpenLink } from "../links/handle-open-link.js";
import { resolveRealContainment } from "../links/real-containment.js";
import { toLintDiagnostics } from "../lint/lint-diagnostics.js";
import { LintMirror } from "../lint/lint-mirror.js";
import type { StatusBarSlots } from "../status-bar.js";
import type { DeadTabs } from "../surface/dead-tabs.js";
import { openKeptText } from "../surface/kept-text.js";
import { openUntitled } from "../surface/open-untitled.js";
import { DEFAULT_TEXT_EDITOR_VIEW_TYPE, openWith } from "../surface/open-with.js";
import { isOwnTextOpen, openOwnText } from "../surface/own-text-opens.js";
import { isReturningToQuoll } from "../surface/quoll-return.js";
import {
  codeReferenceFileExistsWithinRoot,
  revealCodeReference,
} from "../surface/reveal-code-reference.js";
import { createRevertRescueWiring } from "../surface/revert-rescue-wiring.js";
import { showSafely } from "../surface/show-safely.js";
import { claimSurface } from "../surface/surface-memory.js";
import { finalizeForwardSwap, findSourceTab, runForwardSwitch } from "../surface/surface-swap.js";
import {
  clearActiveSwitchPoster,
  type SwitchPoster,
  setActiveSwitchPoster,
} from "../surface/switch-poster.js";
import { rescueUnsavedDraft, type UnsavedDraft } from "../surface/unsaved-draft-rescue.js";
import type { PanelControls, TestHarness } from "../test-harness.js";
import {
  buildLocalResourceRoots,
  buildResourceBaseUri,
  buildWebviewAssetUris,
} from "../webview-assets.js";
import { buildWebviewHtml } from "../webview-html.js";
import { canHostWrite } from "./can-host-write.js";
import { buildDocumentMessageFromDocument, canonicalDocumentText } from "./document-canonical.js";
import {
  buildCaretApplyMessage,
  buildDirectoryListingMessage,
  buildEditorConfigMessage,
  buildThemeMessage,
} from "./document-message.js";
import { createEditLineage } from "./edit-lineage.js";
import { createEditSettledBarrier } from "./edit-settled-barrier.js";
import { createEffectExecutor } from "./effect-executor.js";
import {
  createDrainingDispatcher,
  createHostSessionCore,
  type HostSessionEffect,
  type HostSessionEvent,
  type HostSessionInputEvent,
  isWriteLockHeld,
} from "./host-session-core.js";
import { createHostSessionStep } from "./host-session-step.js";
import { createSaveFlush } from "./save-flush.js";
import { themeKindFromColorTheme } from "./theme-kind.js";
import { createViewStateStore, type ViewStateStore } from "./view-state-store.js";

const ALIVE_INTERVAL_MS = 5000;

// The end of a path says more than its start, and a message has little room.
const MAX_NAME_LENGTH = 200;

// Full dotted id of the setting that gates the host→Problems lint mirror.
// `affectsConfiguration` matches on this exact key.
const LINT_MIRROR_CONFIG_KEY = "quoll.lint.problems.enabled";

function readLintMirrorEnabled(): boolean {
  return workspace.getConfiguration().get<boolean>(LINT_MIRROR_CONFIG_KEY, true);
}

// `affectsConfiguration` matches on this exact key.
const LINT_GUTTER_CONFIG_KEY = "quoll.lint.gutter.enabled";

function readLintGutterEnabled(): boolean {
  return workspace.getConfiguration().get<boolean>(LINT_GUTTER_CONFIG_KEY, false);
}

// `affectsConfiguration` matches on this exact key.
const PROSE_LINT_CONFIG_KEY = "quoll.lint.prose.enabled";

function readProseLintEnabled(): boolean {
  return workspace.getConfiguration().get<boolean>(PROSE_LINT_CONFIG_KEY, false);
}

// `affectsConfiguration` matches on this exact key.
const SPELLCHECK_CONFIG_KEY = "quoll.editor.spellcheck";

function readSpellcheckEnabled(): boolean {
  return workspace.getConfiguration().get<boolean>(SPELLCHECK_CONFIG_KEY, true);
}

export class QuollEditorPanel implements CustomTextEditorProvider {
  public static register(
    context: ExtensionContext,
    harness?: TestHarness,
    place?: string,
    deadTabs?: DeadTabs
  ): Disposable {
    return window.registerCustomEditorProvider(
      QuollEditorPanel.viewType,
      new QuollEditorPanel(context, harness, place, deadTabs),
      {
        // NOT honoured for a CustomTextEditorProvider on VS Code 1.94: Split
        // Editor still opens a second panel on the same document, so per-URI
        // host state must count panels (see LintMirror.attach / detach).
        supportsMultipleEditorsPerDocument: false,
        // Preserve the webview's CodeMirror state across hide / show
        // cycles. Otherwise (default `false`) a hidden panel is
        // destroyed and re-created — defeating the visible-edge resync
        // suppression AND erasing the user's typed-but-rejected content
        // the instant they switch tabs. Memory cost is per-open-Markdown,
        // acceptable for a Markdown editor.
        webviewOptions: { retainContextWhenHidden: true },
      }
    );
  }

  // Project identity — preserved across the cutover. Changing this breaks
  // user keybindings, editor associations, and the activationEvents entry.
  public static readonly viewType = "quoll.editMarkdown";

  // ONE provider-owned mirror for the whole custom editor, keyed per
  // document.uri. Advisory lint mirror only. The underlying
  // DiagnosticCollection is registered for disposal on extension deactivate;
  // closing the LAST Quoll panel for a uri clears only that uri's Problems
  // entry + cached set (below; a Split Editor sibling keeps them), so multiple
  // open documents never interfere.
  private readonly lintMirror: LintMirror;
  // Per-document view state (folds, scroll anchor, selection) in workspaceState,
  // keyed by document URI. One store per provider (constructed once, from
  // `register`); every panel reads it on `ready` and writes it on
  // `view-state-save`. Split panels on one URI share the key: last writer wins.
  private readonly viewStateStore: ViewStateStore;

  constructor(
    private readonly context: ExtensionContext,
    private readonly harness?: TestHarness,
    // Where text kept by a page may be handed over; see `keptTextPlace`.
    private readonly place?: string,
    private readonly deadTabs?: DeadTabs
  ) {
    const collection = languages.createDiagnosticCollection("quoll");
    context.subscriptions.push(collection);
    this.lintMirror = new LintMirror(collection, readLintMirrorEnabled());
    this.viewStateStore = createViewStateStore(context.workspaceState, () => Date.now());
    // Re-push the flag when the user toggles the setting. Disabling clears the
    // Problems panel; enabling re-populates open documents from cache. The
    // webview lint layer (underlines) is unaffected — it never reads this.
    context.subscriptions.push(
      workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration(LINT_MIRROR_CONFIG_KEY)) {
          this.lintMirror.setEnabled(readLintMirrorEnabled());
        }
      })
    );
  }

  resolveCustomTextEditor(
    document: TextDocument,
    webviewPanel: WebviewPanel,
    _token: CancellationToken
  ): void | Thenable<void> {
    const extensionUri = this.context.extensionUri;

    webviewPanel.webview.options = {
      enableScripts: true,
      // dist/webview/ (bundle) + the document's folder for file-scheme docs
      // (relative-image read path). VS Code blocks any resource outside these
      // roots, so a same-folder image (./img.png, ./sub/img.png) loads but a
      // parent-relative / workspace-shared image (../assets/img.png) does NOT —
      // it resolves to a valid URI yet VS Code refuses the fetch (broken-image
      // icon). This minimal widening is intentional; broadening to the
      // workspace folder is a separate, security-reviewed follow-up. See
      // buildLocalResourceRoots for the non-file (bundle-only) branch.
      localResourceRoots: buildLocalResourceRoots(extensionUri, document),
    };

    // showError centralises window.showErrorMessage with rejection handling
    // (via showSafely). Hoisted above the try/catch below so the catch arm can
    // reuse it instead of inlining a call that would silently swallow toast
    // rejections — the same asymmetry showError closes for every other call
    // site below (grep `showError(` for the full set).
    const showError = (message: string): void => {
      this.harness?.recordError(message);
      showSafely(window.showErrorMessage(message), "showErrorMessage");
    };

    // Reverse editor-switch caret restore (one-shot). A text-editor→Quoll switch
    // (quoll.toggleEditor) stashed the caret under this uri just before creating
    // THIS panel; take it (clearing the store — consumed regardless of whether
    // construction below succeeds) and apply it once at `ready`, after the seed
    // Document. null when this panel was not opened via a switch.
    const switchCaret = takeSwitchCaret(document.uri.toString());
    const openedPage = this.deadTabs?.pageOpened(document.uri, webviewPanel);

    try {
      // Test seam: buildWebviewHtmlOverride (when set) lets the E2E suite
      // force a build failure so the catch arm below is pinned. Production
      // builds construct no harness, so this is always the real builder.
      webviewPanel.webview.html = this.harness?.buildWebviewHtmlOverride
        ? this.harness.buildWebviewHtmlOverride()
        : QuollEditorPanel.getWebviewContent(
            webviewPanel.webview,
            extensionUri,
            document,
            this.place,
            openedPage?.takeFocus
          );
    } catch (err) {
      // getWebviewContent / buildWebviewHtml throws on bad cspSource / nonce /
      // scriptUri / stylesUri (defense-in-depth validators in
      // src/extension/webview-html.ts). Without this catch the throw escapes
      // resolveCustomTextEditor: the webview HTML never gets set, none of the
      // listeners below are wired, and the user sees a silent blank editor.
      // showError keeps parity with every other showError call site below —
      // each one logs the failure AND observes the toast rejection rather
      // than dropping it silently.
      //
      // The tab stays, blank. Disposing the panel here would leave no editor at all:
      // `vscode.openWith` still succeeds, and its callers then close the text tab.
      openedPage?.failed();
      webviewPanel.onDidDispose(() => openedPage?.closed());
      console.error("[quoll] failed to build webview HTML", err);
      showError("Quoll: failed to initialise the editor. See the extension host log for details.");
      return;
    }

    const disposables: Disposable[] = [];
    // Dispose-safety flag. applyEdit / postMessage return Thenables that
    // can settle after onDidDispose has fired (Promise microtask vs
    // synchronous dispose). Every async continuation + listener checks
    // `disposed` before touching the webview to avoid postMessage-after-
    // dispose. The core also tracks `disposed` STATE as the decision
    // authority; this local short-circuits effect delivery (kept in
    // lockstep by onDidDispose, which sets it before dispatching).
    let disposed = false;

    // Register a VS Code Event listener that is skipped once the panel is disposed,
    // returning the Disposable so the caller controls teardown (a wiring factory's
    // `subscribe` closure wraps it as a teardown; a still-inline listener pushes it
    // to `disposables`). Closes over `disposed` once so the
    // `(e) => { if (disposed) return; … }` guard is written a single time.
    const subscribeWhileAlive = <T>(event: Event<T>, handler: (e: T) => void): Disposable =>
      event((e) => {
        if (disposed) {
          return;
        }
        handler(e);
      });

    // Status-bar parity (src/extension/status-bar.ts). A custom editor is not a
    // TextEditor, so window.activeTextEditor is undefined and VS Code drops ALL
    // of its built-in status-bar items. This host-owned surface reintroduces the
    // subset whose data already flows here — caret position, EOL, a static
    // language label — shown ONLY while THIS panel is active. Right-aligned with
    // descending priority so the order matches native (caret leftmost).
    // Under the E2E harness, build recording fakes so a test can observe
    // show/hide/dispose per panel — window.createStatusBarItem is otherwise
    // invisible to the harness. Production keeps the real items. The probes (when
    // present) are handed to panelControls below for per-panel observation. The
    // slots are handed to createCaretHandoffWiring below, which drives them
    // (this panel stays the single window.createStatusBarItem caller).
    const statusBarProbes = this.harness
      ? [
          this.harness.newStatusBarItem(StatusBarAlignment.Right, 102),
          this.harness.newStatusBarItem(StatusBarAlignment.Right, 101),
          this.harness.newStatusBarItem(StatusBarAlignment.Right, 100),
          this.harness.newStatusBarItem(StatusBarAlignment.Right, 99),
        ]
      : null;
    const statusBarSlots: StatusBarSlots = statusBarProbes
      ? {
          caret: statusBarProbes[0],
          eol: statusBarProbes[1],
          language: statusBarProbes[2],
          count: statusBarProbes[3],
        }
      : {
          caret: window.createStatusBarItem(StatusBarAlignment.Right, 102),
          eol: window.createStatusBarItem(StatusBarAlignment.Right, 101),
          language: window.createStatusBarItem(StatusBarAlignment.Right, 100),
          // Appended rightmost (priority 99) so the established caret→eol→
          // language order is undisturbed; word/char count + reading-time.
          count: window.createStatusBarItem(StatusBarAlignment.Right, 99),
        };

    // The pure host-session reducer owns every state mutation (write-lock
    // ordering, resync rules, settlement). This
    // file snapshots live VS Code inputs into EVENTS and runs the returned
    // EFFECTS; see host-session-core.ts for the transition table.
    const core = createHostSessionCore({
      uriString: document.uri.toString(),
      fsPath: document.uri.fsPath,
    });
    let state = core.initialState(document.version);

    // Edit-applied barrier for the document side channels (context-handoff /
    // codex-context-handoff / switch-to-text). It DEFERS a side-channel thunk
    // while the host write lock is held (a flushed edit is still applying —
    // PR #54 flush-before-post + VS Code's non-serialised async handlers) and
    // drains it once a SUCCESSFUL settlement releases the lock, so the handoff
    // reads the APPLIED document rather than the pre-edit snapshot. On a FAILED
    // apply the deferred thunk is dropped (no valid post-edit state). Reads the
    // reducer's published lock state ONLY (isWriteLockHeld); the side channels
    // never enter the reducer.
    const editSettledBarrier = createEditSettledBarrier({
      isLocked: () => isWriteLockHeld(state),
      isDisposed: () => disposed,
    });

    // Queued, non-recursive dispatch. `step` (composed below) runs one
    // transition, COMMITS the resulting state, then runs its effects and settles
    // the barrier; the unit-tested createDrainingDispatcher owns the queue +
    // draining guard, so a re-entrant feedback dispatch (an effect that re-enters
    // the core — applyEdit settlement,
    // construct/apply sync-throw) is flat / FIFO rather than a recursive stack.
    // `dispatch` is declared with definite-assignment so the effect executors
    // below can close over it — they are only invoked once a dispatch is in
    // flight, after this assignment.
    // Typed `HostSessionInputEvent`, not `HostSessionEvent`: the write-lock
    // recovery is COMMITTED (see `recoverStrandedWriteLock` in host-session-step.ts), never queued,
    // and that exclusion is now enforced by the type rather than by this comment
    // — a dispatched recovery would land behind a sibling whose lock-held stash
    // arm then loses its stash to it.
    let dispatch!: (event: HostSessionInputEvent) => void;
    // The transition + effects + barrier release live in host-session-step.ts so
    // the throwing-effects branch has unit-test reach (this closure is
    // vscode-bound). Contract recap, since the ordering here is load-bearing:
    // the settle runs UNCONDITIONALLY — a throwing effect used to skip it and
    // strand a deferred side channel — and its `applied` verdict is read from
    // the EVENT, false for a FAILED apply settlement (then the deferred
    // thunk is dropped: the edit never landed, so it would read pre-edit state)
    // and for `disposed` (dropped too: the panel is going away).
    // It still runs AFTER the effects so a deferred side channel observes them
    // (the ack Document is already posted). Note WHY that ordering is NOT what
    // keeps a stash drain deferred: the re-acquired lock
    // (`pendingApplyBaseVersion`) is part of the STATE the reducer returns
    // (host-session-core's `applyEditSettled` drain arm), which `commitTransition`
    // commits BEFORE the effect list — the `applyEdit` EFFECT never touches
    // `state`, so `isWriteLockHeld(state)` reads true either way. Side channels
    // are async (`void handle…` / `void openWith…`) and do not
    // synchronously re-enter dispatch, so this cannot recurse into the active
    // drain loop; the barrier also isolates any synchronous thunk throw via
    // onError.
    // ONE state-committing lambda, shared by the normal transition and the
    // write-lock recovery, so the two cannot drift on how state is committed.
    const commitTransition = (event: HostSessionEvent): readonly HostSessionEffect[] => {
      const result = core.transition(state, event);
      state = result.state;
      return result.effects;
    };
    const step = createHostSessionStep({
      commitTransition,
      // `runEffects` is LATE-BOUND: the executor that owns it is destructured
      // BELOW this point, so it must be reached through a lambda (a direct
      // reference here would be a TDZ error). `editSettledBarrier` is already
      // constructed above; its lambda is plain delegation.
      runEffects: (effects) => runEffects(effects),
      settleEditBarrier: (applied) => editSettledBarrier.settle(applied),
    });
    dispatch = createDrainingDispatcher<HostSessionInputEvent>(step);

    // canWriteNow gates host-side writes to on-disk file: documents only
    // (see src/extension/session/can-host-write.ts). Re-checked at post time so
    // a runtime filesystem flip (read-only mount) is reflected on the
    // next Document push.
    const canWriteNow = (): boolean =>
      canHostWrite(document.uri.scheme, (scheme) => workspace.fs.isWritableFileSystem(scheme));

    // The text last handed to the webview, for telling an EOL-only version
    // advance from a foreign edit (session/edit-lineage.ts). Recorded as a side
    // effect of the two docVersion-carrying builders — the one place that knows
    // exactly which text went out under which label — and reset by every host
    // apply (see `applyEditSeam.apply`). A failed read resets it (every query
    // then answers null = today's version-only judgement) and never blocks the
    // post or the dispatch.
    const lineage = createEditLineage((err) =>
      console.warn("[quoll] edit-lineage read failed; judging by version only", err)
    );
    // The lineage answer for a lock-free resync. `null` while the write lock is
    // held: the reducer ignores it there, and no extra getText() runs under
    // the lock.
    const liveLineageSince = (readLiveText: () => string): number | null =>
      isWriteLockHeld(state) ? null : lineage.lineageSince(readLiveText);

    // Test mode routes the open through the harness, so E2E suites that are not
    // about it never get a dirty untitled document. LAZY: read at call time — the
    // E2E suites swap the override after construction.
    const openUntitledTab = (content: string): Thenable<unknown> =>
      (this.harness?.openUntitledOverride ?? openUntitled)(content);

    // Untitled delivery for reducer-owned post-dispose write-failure rescue.
    // Recovery ownership and limits:
    // ARCHITECTURE.md's surface/unsaved-draft-rescue.ts entry.
    const rescueDraft = (draft: UnsavedDraft): void =>
      rescueUnsavedDraft(draft, document.uri.fsPath, {
        openUntitled: openUntitledTab,
        showWarning: (message) => window.showWarningMessage(message),
        showError: (message) => window.showErrorMessage(message),
      });

    // Effect executor — owns `post`, `runApplyEdit`, and
    // `runEffects` (extracted to src/extension/session/effect-executor.ts so the
    // dispose / lifecycle branches get direct unit tests). It stays vscode-free:
    // every VS Code touch (postMessage surface, WorkspaceEdit build/apply,
    // document text/version, theme/canWrite reads, handleOpenExternal, the
    // message builders) is injected here. The builders are closures that read
    // live theme/canWrite at CALL time, preserving the freshness contract.
    const { post, runEffects } = createEffectExecutor({
      isDisposed: () => disposed,
      dispatch: (event) => dispatch(event),
      // Route postMessage through the harness override when present so tests can
      // exercise the non-acceptance arms (ok=false / reject). Production builds
      // construct no harness, so the override is undefined and the real webview
      // surface is used directly. LAZY: `this.harness?.webviewPostMessageOverride`
      // is re-read on every send — the E2E harness swaps the override PER TEST
      // (after this panel is constructed), so an eagerly-captured surface would
      // pin the construction-time binding and ignore the swap (pinned by the
      // send-sync-throw-guarded e2e).
      send: (m) =>
        (
          this.harness?.webviewPostMessageOverride ?? ((mm) => webviewPanel.webview.postMessage(mm))
        )(m),
      // Stamp the sending panel's URI: the harness keeps ONE event stream for
      // every panel, so an e2e that opens two panels can otherwise only count
      // posts, not tell which webview a command reached.
      recordEvent: (m) => this.harness?.recordEvent(m, document.uri.toString()),
      showError,
      rescueUnsavedDraft: rescueDraft,
      canWrite: canWriteNow,
      buildSeedDocument: (docVersion, externalEpoch, epochGeneration, settledEditId) => {
        const message = buildDocumentMessageFromDocument(document, {
          docVersion,
          themeKind: themeKindFromColorTheme(window.activeColorTheme.kind),
          canWrite: canWriteNow(),
          externalEpoch,
          epochGeneration,
          settledEditId,
        });
        lineage.noteHandedText(() => message.content, docVersion, document.version);
        return message;
      },
      buildTheme: (themeKind) => buildThemeMessage(themeKind),
      applyEditSeam: createDocumentWriteAdapter(document, (edit) => {
        // The document is about to carry the webview's own text, which it was
        // never handed: an external undo back to the lineage text must not make
        // an Edit on an old label look current. The ack (or the next Document)
        // re-anchors.
        lineage.reset();
        // Tests can install or change the override after the panel opens.
        return this.harness?.applyEditOverride
          ? this.harness.applyEditOverride(edit)
          : workspace.applyEdit(edit);
      }),
      openExternal: (href) => handleOpenExternal(href, { showError }),
    });

    // To every page, hidden ones too: a page looks for text that a dead page left
    // when its host has just spoken.
    const aliveTimer = setInterval(() => post(buildAliveMessage()), ALIVE_INTERVAL_MS);
    disposables.push({ dispose: () => clearInterval(aliveTimer) });

    let webviewReady = false;
    let pendingSwitch = false;
    let startupNoticeShown = false;
    let startupTimer: ReturnType<typeof setTimeout> | undefined;
    const switchPoster: SwitchPoster = (uriKey) => {
      if (uriKey !== document.uri.toString()) {
        return false;
      }
      if (webviewReady) {
        post(buildSwitchCommandMessage());
      } else {
        pendingSwitch = true;
        if (!startupNoticeShown && startupTimer === undefined) {
          startupTimer = setTimeout(() => {
            startupTimer = undefined;
            if (disposed || webviewReady || !pendingSwitch) {
              return;
            }
            startupNoticeShown = true;
            showSafely(
              window.showWarningMessage(
                "Quoll: the editor has not finished starting, so the switch to text is waiting. If this persists, reload the window."
              ),
              "showWarningMessage"
            );
          }, 5000);
        }
      }
      return true;
    };
    // Save flush: hold a save of THIS document until the webview has flushed its
    // debounced Edit into it (a Cmd+S inside the 300 ms window would otherwise
    // write the bytes from before the last keystrokes). Pure side channel — it
    // never enters the reducer or the write lock. Gated on `webviewReady`: an
    // unseeded webview cannot answer, so waiting would only stall the save.
    // `waitUntil` must be called synchronously inside the listener.
    const saveFlush = createSaveFlush({
      post: (requestId, onUndelivered) => post(buildSaveFlushMessage(requestId), onUndelivered),
    });
    disposables.push(
      subscribeWhileAlive(workspace.onWillSaveTextDocument, (e) => {
        if (e.document.uri.toString() === document.uri.toString() && webviewReady) {
          e.waitUntil(saveFlush.request());
        }
      })
    );

    // onDidChangeViewState does NOT fire for the initial active state, so
    // register once here if this panel opens active (the edge handler owns it
    // thereafter). This runs after `post` is defined.
    if (webviewPanel.active) {
      setActivePanelPost(post);
      setActiveSwitchPoster(switchPoster);
    }

    // Image-write executor. Orthogonal to the document-text write lock (it writes
    // a SEPARATE binary file, not the TextDocument), so it does NOT enter the
    // host-session core. The VS Code wiring (assets/ dir create + write, override
    // resolution, result post) lives in createImageWriteWiring; canWriteNow() is
    // the read-only guard (defense in depth: the webview also drops paste on
    // !canWrite). No shared mutable state with the reducer.
    const imageWriteWiring = createImageWriteWiring({
      documentUri: document.uri,
      canWrite: canWriteNow,
      realContainment: resolveRealContainment,
      showError,
      post,
      writeFileOverride: () => this.harness?.writeImageFileOverride ?? null,
    });

    // Status-bar + caret-handoff wiring (see caret-handoff-wiring.ts). Owns the
    // status-bar controller, the per-panel caret locals, applyCaretToText-
    // Editor, the selection/active-editor caret trackers, and the active-edge
    // half of onDidChangeViewState. Pure side channel vs the reducer; the core
    // `viewStateVisible` resync dispatch is injected (dispatchViewStateVisible)
    // so the reducer dispatch stays here, and the webview `caret-apply` post is
    // injected (postCaretApply). Constructed AFTER `post`/`dispatch` exist. The
    // panel keeps building the status-bar SLOTS (harness-aware) so it stays the
    // single window.createStatusBarItem caller and can expose the probes on
    // panelControls. Disposed with the panel via the teardown loop below.
    // One-shot latch shared by the two handoff wirings: the context-handoff
    // reveal arms it before its showTextDocument; the caret tracker consumes it
    // so the reveal's line-range selection is not collapsed. See
    // reveal-caret-suppression.ts. One per panel (function-scoped, never
    // module-level — like the other per-panel caret locals).
    const revealCaretSuppression = createRevealCaretSuppression();
    const dispatchViewStateVisible = (): void =>
      dispatch({
        type: "viewStateVisible",
        documentVersion: document.version,
        lineageSince: liveLineageSince(() => canonicalDocumentText(document)),
      });
    const caretWiring = createCaretHandoffWiring({
      document,
      webviewPanel,
      statusBarSlots,
      switchCaret,
      isDisposed: () => disposed,
      postCaretApply: (caret) => post(buildCaretApplyMessage(caret)),
      dispatchViewStateVisible,
      consumeRevealCaretSuppression: () => revealCaretSuppression.consume(),
      isReturningToQuoll: () => isReturningToQuoll(document.uri.toString()),
      isReplacingDeadTab: () => this.deadTabs?.isReplacing(document.uri) === true,
    });
    disposables.push(caretWiring);

    // Revert-rescue wiring (see revert-rescue-wiring.ts + docs/LEARNING.md). VS
    // Code core reverts the shared working copy when THIS custom editor tab is
    // closed via "Don't Save" while a built-in text editor for the same resource
    // stays open. The provider has no hook to PREVENT that, so the factory REPAIRS
    // it on dispose (and the reverse text-tab-close direction while alive). It also
    // owns the lock-free external-edit `documentChanged` coalescing (the
    // onDidChangeTextDocument body). The panel injects the VS Code event sources as
    // subscribe closures (uri filter + TabInput* detection stay here) and the lazy
    // reducer/write reads; the factory owns the tracker + decision + restore edit.
    // Created HERE (the old onDidChangeTextDocument site) so the doc-change
    // subscription keeps its former disposables position. The tab-close
    // subscription (formerly registered later) now tears down at this earlier
    // slot — behaviourally inert: teardown is a side-effect-free unsubscribe and
    // both handlers are disposed-guarded no-ops once torn down.
    const uriString = document.uri.toString();
    const revertRescueWiring = createRevertRescueWiring({
      document,
      isDisposed: () => disposed,
      isWriteLockHeld: () => isWriteLockHeld(state),
      canWrite: canWriteNow,
      hasSurvivingEditor: () =>
        window.tabGroups.all.some((group) =>
          group.tabs.some(
            (tab) =>
              (tab.input instanceof TabInputText && tab.input.uri.toString() === uriString) ||
              (tab.input instanceof TabInputTextDiff && tab.input.modified.toString() === uriString)
          )
        ),
      dispatchDocumentChanged: (documentVersion) => {
        dispatch({
          type: "documentChanged",
          documentVersion,
          lineageSince: liveLineageSince(() => canonicalDocumentText(document)),
        });
        // A documentChanged fire means the buffer content advanced — refresh the
        // word/char count slot off the same signal, no extra listener. The scan
        // itself is trailing-debounced inside refreshCount, so it stays off this
        // (write-locked, per-flush) path. (Routing — immediate vs coalesced —
        // lives in revert-rescue-wiring's onDocumentChange.)
        caretWiring.refreshCount();
      },
      showError,
      subscribeDocumentChange: (onChange) => {
        const sub = subscribeWhileAlive(workspace.onDidChangeTextDocument, (e) => {
          if (e.document.uri.toString() !== uriString) {
            return;
          }
          onChange();
        });
        return () => sub.dispose();
      },
      subscribeTextTabClose: (onClose) => {
        const sub = subscribeWhileAlive(window.tabGroups.onDidChangeTabs, (e) => {
          const closedThisDoc = e.closed.some(
            (tab) =>
              (tab.input instanceof TabInputText && tab.input.uri.toString() === uriString) ||
              (tab.input instanceof TabInputTextDiff && tab.input.modified.toString() === uriString)
          );
          // A text tab that Quoll itself opened and closes: nobody discarded anything.
          if (!closedThisDoc || isOwnTextOpen(uriString)) {
            return;
          }
          onClose();
        });
        return () => sub.dispose();
      },
    });
    disposables.push(revertRescueWiring);

    // Theme sync: forwards a color-theme change as a `themeChanged` core event
    // (a core SIGNAL — it touches no document / write-lock / caret state). The
    // panel's `subscribe` closure maps ColorThemeKind → themeKind via
    // themeKindFromColorTheme (keeping the factory vscode-free); the factory
    // forwards that themeKind to dispatch.
    const themeSync = createThemeSyncWiring({
      subscribe: (onThemeChange) => {
        const sub = subscribeWhileAlive(window.onDidChangeActiveColorTheme, (e) =>
          onThemeChange(themeKindFromColorTheme(e.kind))
        );
        return () => sub.dispose();
      },
      onThemeChange: (themeKind) => dispatch({ type: "themeChanged", themeKind }),
    });
    disposables.push(themeSync);

    // Editor-surface config push (side channel, does NOT enter the host-session
    // core — the gutter/spellcheck flags are independent of document/edit
    // lifecycle). `push()` is called at seed + `ready` (so it lands regardless
    // of which handshake wins); the subscription re-pushes on a relevant
    // onDidChangeConfiguration. Idempotent webview-side. Created HERE (the old
    // config-listener site) so its disposables position — hence teardown order —
    // is unchanged.
    // Production config-get: resource-scoped to THIS document so a folder-level
    // override in a multi-root workspace is read + pushed for the right file.
    // NOTE: this deviates from the existing unscoped
    // readLintGutterEnabled/readSpellcheckEnabled reads — those are booleans with
    // no per-folder story yet; the preset reads are new and resource-correct from
    // the start. (A later PR can align the lint/spellcheck reads; out of scope here.)
    const getPref = (key: string, def: string): string =>
      workspace.getConfiguration(undefined, document.uri).get<string>(key, def);

    const editorConfig = createEditorConfigWiring({
      subscribe: (onRelevantChange) => {
        const sub = subscribeWhileAlive(workspace.onDidChangeConfiguration, (e) => {
          // The 4 preset keys are RESOURCE-SCOPED: pass document.uri so an
          // unrelated folder's change does NOT fire a redundant same-value push
          // into this webview (setEditorPrefs has no same-value guard, so a
          // redundant push = a real CM dispatch). lintGutter/spellcheck stay
          // unscoped, matching the existing boolean-read precedent. Extracted to
          // a pure predicate so the document.uri argument is unit-testable.
          if (
            isRelevantConfigChange(e, document.uri, [
              LINT_GUTTER_CONFIG_KEY,
              PROSE_LINT_CONFIG_KEY,
              SPELLCHECK_CONFIG_KEY,
            ])
          ) {
            onRelevantChange();
          }
        });
        return () => sub.dispose();
      },
      push: () =>
        post(
          buildEditorConfigMessage(
            readLintGutterEnabled(),
            readProseLintEnabled(),
            readSpellcheckEnabled(),
            readEditorPrefs(getPref)
          )
        ),
    });
    disposables.push(editorConfig);

    // Settings requests from this panel's popover. Closing the panel does not
    // cancel an accepted one: `post` drops the re-push once disposed.
    const configRequestDeps: HandleResetConfigDeps = {
      readPref: (key) => readEditorPref(key, getPref),
      updateConfig: (key, value) =>
        workspace.getConfiguration().update(key, value, ConfigurationTarget.Global),
      inspectOverride: (key) => {
        // Resource-scoped inspect so a workspace-FOLDER override for THIS
        // document is seen (workspaceFolderValue is only populated when
        // the configuration is scoped to a resource uri).
        const info = workspace.getConfiguration(undefined, document.uri).inspect<string>(key);
        return {
          workspace: info?.workspaceValue !== undefined,
          folder: info?.workspaceFolderValue !== undefined,
        };
      },
      // Where nothing is written (override, failure) no onDidChangeConfiguration
      // follows, so this is the only signal that clears the popover's pending row.
      repush: () => editorConfig.push(),
      showInfo: (message) =>
        showSafely(window.showInformationMessage(message), "showInformationMessage"),
      showError,
    };
    const configRequests = createConfigRequestQueue({
      update: (key, value) => handleUpdateConfig(key, value, configRequestDeps),
      reset: () => handleResetConfig(configRequestDeps),
    });

    // Active-edge tracking for the host commands' forward target.
    // PR6 (#179) moved the status-bar + caret-apply active edge into
    // createCaretHandoffWiring (above); this small listener owns ONLY the
    // active-panel latches (the host-command panel post and the switch poster)
    // — set while this panel is the active editor, clear otherwise. Both
    // ops are idempotent (set overwrites the global; clear is identity-guarded),
    // so no inactive→active edge detection is needed. Kept separate from the
    // caret wiring so command forwarding stays single-responsibility.
    webviewPanel.onDidChangeViewState(
      (e) => {
        if (disposed) {
          return;
        }
        if (e.webviewPanel.active) {
          setActivePanelPost(post);
          setActiveSwitchPoster(switchPoster);
        } else {
          clearActivePanelPost(post);
          clearActiveSwitchPoster(switchPoster);
        }
      },
      undefined,
      disposables
    );

    // --- Dirty-doc on-disk conflict watcher ---------------------------------
    // The VS Code wiring (file-scheme gate, parent-folder fs watcher, disk-read /
    // prompt / true-revert dep closures) lives in createDiskConflictWiring; the
    // pure orchestration stays in dirty-doc-conflict-watcher.ts. A non-file doc
    // gets an inert no-op wiring (nothing to diverge from). Disposed with the
    // panel (the wiring bundles both the fs watcher and the conflict watcher into
    // one dispose). All reads stay lazy (isDirty / buffer text / harness override
    // / viewColumn) so behaviour matches the former inline closures exactly.
    disposables.push(
      createDiskConflictWiring({
        documentUri: document.uri,
        isDisposed: () => disposed,
        isDirty: () => document.isDirty,
        readBufferText: () => canonicalDocumentText(document),
        promptOverride: () => this.harness?.diskConflictPromptOverride ?? null,
        // The active-editor confirm + gate logic lives in buildActiveGatedRevert
        // (unit-tested); the panel supplies only these logic-free adapters over
        // webviewPanel. isPanelActive reads webviewPanel.active (throws after
        // dispose — the factory guards on isDisposed before every read).
        revealPanel: () => webviewPanel.reveal(webviewPanel.viewColumn, false),
        isPanelActive: () => webviewPanel.active,
        subscribePanelViewStateChange: (onChange) => {
          const sub = webviewPanel.onDidChangeViewState(() => onChange());
          return () => sub.dispose();
        },
        showError,
      })
    );

    // Context-handoff wiring (Claude Code tier-0 delegation + Codex whole-file
    // add). Pure side channel — never enters the host-session core; it defers
    // both arms behind the editSettledBarrier so a handoff reads the APPLIED
    // document after an in-flight edit settles. The tier-0 reveal choreography,
    // the activeTextEditor guard, and the Codex single-flight guard all live in
    // createContextHandoffWiring. Both handoffs wait for edit settlement.
    const contextHandoffWiring = createContextHandoffWiring({
      document,
      viewType: QuollEditorPanel.viewType,
      editSettledBarrier,
      isDisposed: () => disposed,
      armRevealCaretSuppression: () => revealCaretSuppression.arm(),
    });

    const handleInbound = (raw: unknown): void => {
      if (disposed) {
        return;
      }
      if (!isWebviewToHost(raw)) {
        // Symmetric with the other silent-drop paths (write-lock inbound
        // Edit, write-lock ready) that log via console.warn. Inbound
        // validation failure is the most likely surface to hide a real
        // bug (protocol-bump mismatch, host/webview bundle divergence,
        // future external poster); without a log a "webview seems
        // frozen and nothing reaches the host" report has no signal to
        // distinguish validation failure from transport loss. Logging
        // only the type preview avoids leaking arbitrary payload to
        // the Output channel.
        const preview =
          typeof raw === "object" && raw !== null && "type" in (raw as Record<string, unknown>)
            ? (raw as Record<string, unknown>).type
            : typeof raw;
        console.warn("[quoll] dropping inbound webview message: failed validator", { preview });
        return;
      }
      switch (raw.type) {
        case "ready":
          dispatch({
            type: "ready",
            documentVersion: document.version,
            lineageSince: liveLineageSince(() => canonicalDocumentText(document)),
          });
          // Guard-less: relies on handleInbound's top-of-function `disposed`
          // guard above, which already gates this whole switch.
          editorConfig.push();
          // One-shot view-state restore (null when nothing is stored). Pure side
          // channel: the webview holds it until its first Document is applied,
          // so it may precede the seed. Posted BEFORE the switch caret so a
          // carried caret (which latches the webview's interaction guard) wins
          // over the stored view.
          post(buildViewStateRestoreMessage(this.viewStateStore.read(document.uri.toString())));
          // Reverse switch caret restore (one-shot; see caret-handoff-wiring.ts).
          caretWiring.applySwitchCaretOnReady();
          webviewReady = true;
          clearTimeout(startupTimer);
          startupTimer = undefined;
          if (pendingSwitch) {
            pendingSwitch = false;
            post(buildSwitchCommandMessage());
          }
          return;
        case "save-flush-done":
          saveFlush.acknowledge(raw.requestId);
          return;
        case "kept-text":
          // Text of a page that ended before a host confirmed it. Pure side
          // channel: it opens other documents and touches neither this one nor
          // the write lock.
          void openKeptText(raw, {
            openUntitled: openUntitledTab,
            showWarning: (message) =>
              showSafely(window.showWarningMessage(message), "showWarningMessage"),
            showError,
          }).then((ok) => post(buildKeptTextDoneMessage(raw.id, ok)));
          return;
        case "can-store":
          openedPage?.setCanStore(raw.value);
          return;
        case "edit":
          // Snapshot the live VS Code inputs the core needs to decide the
          // verdict (document.version for the source-of-truth resync,
          // canWriteNow() for the readonly gate, canonical text for the
          // no-op comparison) — the transition is then a pure function of
          // these. When the write lock is held the edit is STASHED (core
          // `edit` arm reads content/baseDocVersion only, never
          // currentContent), so skip the O(n) canonicalisation: the drain takes
          // its snapshot from the settlement instead — `applyEditSettled` carries
          // `currentContent` (effect-executor's runApplyEdit fills it from the
          // write pipeline's `result.settledContent`). host-session-core gates on
          // it first (`canDrain`: currentContent must match inFlightContent, else
          // an external edit that raced the apply→settle window wins instead of
          // being clobbered) and only then passes it into `decideEdit` alongside
          // the stash. No host re-read is needed here.
          {
            const currentContent = isWriteLockHeld(state) ? "" : canonicalDocumentText(document);
            dispatch({
              type: "edit",
              baseDocVersion: raw.baseDocVersion,
              editId: raw.editId,
              content: raw.content,
              documentVersion: document.version,
              canWrite: canWriteNow(),
              currentContent,
              lineageSince: liveLineageSince(() => currentContent),
            });
          }
          return;
        case "open-external":
          dispatch({ type: "openExternal", href: raw.href });
          return;
        case "open-link":
          // Direct host-side navigation without a core reducer transition.
          // The host owns document.uri; the webview sent only
          // the decoded relative destination string. handleOpenLink resolves it
          // against THIS document's directory, enforces workspace/doc-dir
          // containment, and routes .md to Quoll or other regular files to
          // VS Code's default editor. No edit-settled barrier: it opens a DIFFERENT
          // document and reads only the stable document.uri (never the in-flight
          // content/dirty state). Dropped when disposed by the top-of-handleInbound
          // guard, like every other side channel.
          void handleOpenLink(raw.href, {
            documentUri: document.uri,
            joinPath: (base, ...segments) => Uri.joinPath(base, ...segments),
            workspaceFolderOf: (uri) => workspace.getWorkspaceFolder(uri)?.uri,
            realContainment: resolveRealContainment,
            isDisposed: () => disposed,
            openWith:
              this.harness?.openLinkOverride ?? ((uri) => openWith(uri, QuollEditorPanel.viewType)),
            isRegularFile,
            openDefault: openInDefaultEditor,
            showError,
          });
          return;
        case "list-directory":
          void handleListDirectory(raw.requestId, raw.dir, {
            documentUri: document.uri,
            joinPath: (base, ...segments) => Uri.joinPath(base, ...segments),
            workspaceFolderOf: (uri) => workspace.getWorkspaceFolder(uri)?.uri,
            realContainment: resolveRealContainment,
            readDirectory: (uri) => workspace.fs.readDirectory(uri),
            isDisposed: () => disposed,
            post: (requestId, entries) => post(buildDirectoryListingMessage(requestId, entries)),
          });
          return;
        case "open-code-reference":
          // Direct host-side side effect (like open-link): resolves the
          // UNTRUSTED path against the workspace-folder roots, re-validates,
          // and opens a plain text editor at the line. No editSettledBarrier —
          // reads only the stable document.uri, opens a different document.
          // void is safe: the handler captures all its own errors internally.
          void handleOpenCodeReference(
            { path: raw.path, line: raw.line, col: raw.col },
            {
              documentUri: document.uri,
              workspaceFolderUris: (workspace.workspaceFolders ?? []).map((f) => f.uri),
              joinPath: (base, ...segments) => Uri.joinPath(base, ...segments),
              pathExists:
                this.harness?.codeReferenceExistsOverride ?? codeReferenceFileExistsWithinRoot,
              revealInTextEditor: this.harness?.openCodeReferenceOverride ?? revealCodeReference,
              showError,
            }
          );
          return;
        case "image-write":
          imageWriteWiring.handle(raw.requestId, raw.data);
          return;
        case "context-handoff":
          contextHandoffWiring.handleContextHandoff({
            hasSelection: raw.hasSelection,
            startLine: raw.startLine,
            endLine: raw.endLine,
          });
          return;
        case "codex-context-handoff":
          contextHandoffWiring.handleCodexContextHandoff();
          return;
        case "lint-diagnostics":
          // Advisory lint mirror → Problems panel. Pure side channel: it does
          // NOT enter the host-session core (no write lock, no document
          // mutation), mirroring image-write / context-handoff. The wire
          // carries line/character ranges, so the conversion is
          // host-document-independent (no positionAt) — EOL-correct and
          // stale-safe. Severities are Warning/Information only. The outer
          // `if (disposed) return` at the top of handleInbound already guards
          // a dispose race. Gated by quoll.lint.problems.enabled via
          // LintMirror; in-editor underlines stay unconditional (webview side).
          this.lintMirror.mirror(document.uri, toLintDiagnostics(raw.diagnostics));
          return;
        case "caret-report":
          // Pure side channel: store the webview's latest caret for the
          // Quoll→text-editor handoff. Never enters the host-session core
          // (no write lock, no document mutation) — like lint-diagnostics /
          // context-handoff. See caret-handoff-wiring.ts.
          caretWiring.reportCaret({
            line: raw.line,
            character: raw.character,
            selectedChars: raw.selectedChars,
          });
          return;
        case "switch-to-text": {
          // Wait for any applying edit before opening the second tab. Finalize
          // never throws and closes the Quoll tab only after a safe save; every
          // stopped switch reports an abort so the webview releases its lock.
          const sourceTab = findSourceTab(
            document.uri.toString(),
            "quoll",
            QuollEditorPanel.viewType
          );
          runForwardSwitch({
            barrier: editSettledBarrier,
            claim: () => claimSurface(document.uri.toString()),
            open: () =>
              openOwnText(document.uri.toString(), () =>
                openWith(document.uri, DEFAULT_TEXT_EDITOR_VIEW_TYPE)
              ),
            restoreCaret: () => {
              const caret = caretWiring.getCaret();
              if (caret !== null) {
                const editor = window.visibleTextEditors.find(
                  (e) => e.document.uri.toString() === document.uri.toString()
                );
                if (editor) {
                  caretWiring.applyCaretToTextEditor(editor, caret);
                }
              }
            },
            finalize: (claim) => finalizeForwardSwap(document.uri, sourceTab, claim),
            postAborted: () =>
              post(buildSwitchAbortedMessage(), () =>
                showError(
                  "Quoll: could not unlock the editor after switching. Please reload the window."
                )
              ),
            onError: (err) => {
              showSafely(
                window.showErrorMessage(
                  `Quoll: could not open the text editor: ${
                    err instanceof Error ? err.message : String(err)
                  }`
                ),
                "showErrorMessage"
              );
            },
          });
          return;
        }
        case "update-config":
          // Pure side channel: persist an editor-surface preset to GLOBAL config.
          // Never enters the host-session core (no write lock, no document
          // mutation) — like open-external / open-link. handleUpdateConfig
          // re-validates key+value, resets on a default id, and refuses to write
          // blind under a workspace override. onDidChangeConfiguration then
          // re-pushes editor-config to every open webview.
          configRequests.update(raw.key, raw.value);
          return;
        case "reset-config":
          // Pure side channel, queued with update-config: the message names no
          // setting, so handleResetConfig alone decides what is written.
          configRequests.reset();
          return;
        case "view-state-save":
          // Pure side channel: persist the webview's view state for this URI.
          // Never enters the host-session core (no write lock, no document
          // mutation) — like caret-report. Re-validated by the store on read.
          this.viewStateStore.save(document.uri.toString(), raw.state);
          return;
        default: {
          // Exhaustiveness guard — when a new WebviewToHost variant is
          // added without a case here, TS flags the assignment as
          // `never` at compile time. The isWebviewToHost boundary
          // validator already rejects unknown wire types, so this arm
          // is unreachable under the protocol; it documents the
          // closed-union invariant statically.
          const _exhaustive: never = raw;
          throw new Error(
            `[quoll] unhandled WebviewToHost: ${(_exhaustive as { type: string }).type}`
          );
        }
      }
    };

    webviewPanel.webview.onDidReceiveMessage(
      (raw: unknown) => {
        this.harness?.recordInbound(raw);
        handleInbound(raw);
      },
      undefined,
      disposables
    );

    // Install panelControls on the harness AFTER message registration so a
    // test that races setActivePanel against the eager-seed Document still
    // sees activePanel non-null by the time the seed event is recorded.
    // The eager `dispatch({ type: "seed" })` at the end of
    // resolveCustomTextEditor fires AFTER this install — ordering invariant
    // pinned.
    let panelControls: PanelControls | null = null;
    if (this.harness) {
      panelControls = {
        document,
        webviewPanel,
        simulateInbound: handleInbound,
        // Mirror the real onDidReceiveMessage callback (record THEN
        // handle) so a test can drive a wire-malformed payload through
        // the validator and observe both arms — the inbound recorder
        // firing pre-validator and the validator drop (no Document
        // follows). `simulateInbound` cannot: it skips recordInbound
        // and its WebviewToHost param rejects a malformed payload at
        // compile time.
        rawSimulate: (raw: unknown) => {
          this.harness?.recordInbound(raw);
          handleInbound(raw);
        },
        // Non-null in this branch: `this.harness` gates both the probe build
        // above and this panelControls install, so statusBarProbes is set.
        statusBarItems: statusBarProbes ?? [],
        // Same disposed guard as the caret wiring's view-state handler.
        simulateViewStateVisible: () => {
          if (!disposed) {
            dispatchViewStateVisible();
          }
        },
      };
      this.harness.setActivePanel(panelControls);
    }

    // Paired with the detach in onDidDispose below — registered side by side so
    // nothing between them can throw and leak the per-URI panel count.
    this.lintMirror.attach(document.uri);
    webviewPanel.onDidDispose(() => {
      // Snapshot the write lock + cancel the pending coalesced documentChanged
      // BEFORE the disposed transition clears the lock (prepareDispose reads
      // isWriteLockHeld(state) NOW). MUST run before dispatch({ type: "disposed" }).
      revertRescueWiring.prepareDispose();
      // Set the local guard FIRST (arms the executor / listener guards), then drive
      // the core's `disposed` transition (releases the lock while retaining the
      // stash for reducer disposition), then tear down. The edit-settled barrier does
      // not need this order: the `disposed` step drops the deferred side
      // channels by its own verdict (`isEditApplied`). Flag-first stays as the
      // defence for a `disposed` transition that throws.
      disposed = true;
      // Release this panel's caret-handoff owner claim right after the flag and
      // before anything that can throw (the `disposed` dispatch, the disposables
      // loop): a skipped release would leave this dead panel as the owner, and
      // its own listener is now disposed-guarded, so a surviving same-uri panel
      // would never apply its caret. Cannot throw; caretWiring.dispose()
      // repeats it as a no-op.
      caretWiring.releaseHandoffClaim();
      openedPage?.closed();
      clearTimeout(startupTimer);
      startupTimer = undefined;
      // Release any save waiting on the webview: `post` self-suppresses once
      // disposed, so nothing else would resolve it before its timeout.
      saveFlush.dispose();
      // Clear the panel post immediately so host commands can never forward
      // to a disposing panel. Primary guard; `post` (createEffectExecutor) is a
      // backstop that self-suppresses after dispose (effect-executor.ts).
      clearActivePanelPost(post);
      clearActiveSwitchPoster(switchPoster);
      dispatch({ type: "disposed" });
      // Clear THIS document's lint diagnostics when its last Quoll panel closes
      // (a Split Editor sibling may still be open on the same uri). The
      // collection itself outlives the panel (disposed via context.subscriptions on
      // extension deactivate); only this uri's entry is removed so a re-open
      // re-populates cleanly.
      this.lintMirror.detach(document.uri);
      if (panelControls) {
        this.harness?.setActivePanel(null, panelControls);
      }
      // VS Code's Disposable.from is a plain loop with no per-item try/catch: a
      // throwing dispose() aborts the rest, leaking the remaining items. The outer
      // try/catch at least surfaces the error. This tears down revertRescueWiring's
      // subscriptions too (pushed to disposables above).
      try {
        Disposable.from(...disposables).dispose();
      } catch (err) {
        console.error("[quoll] error during disposables teardown", err);
      } finally {
        disposables.length = 0;
      }
      // Revert-rescue AFTER teardown: the edit targets the TextDocument (not the
      // disposed webview), and the surviving editor keeps the document alive so
      // applyEdit is not a no-op. Uses the write-lock snapshot from prepareDispose.
      revertRescueWiring.rescueOnDispose();
      if (QUOLL_PERF) {
        perfReport("host:session");
      }
    });

    // Eager seed: VS Code buffers webview.postMessage calls after
    // webview.html = ... until the webview script registers its
    // message listener. Buffering is internal-implementation behaviour
    // not formally documented in the VS Code API, but stable for years.
    // The Ready handshake (webview → 'ready' → host → postDocument) is
    // the reliable fallback path. If VS Code ever stops buffering, the
    // eager seed becomes a no-op and Ready takes over.
    dispatch({ type: "seed", documentVersion: document.version });
    editorConfig.push();
  }

  static getWebviewContent(
    webview: Webview,
    extensionUri: Uri,
    document: TextDocument,
    place: string | undefined,
    takeFocus = false
  ): string {
    const nonce = getNonce();
    const assetUris = buildWebviewAssetUris(webview, extensionUri);
    return buildWebviewHtml({
      cspSource: webview.cspSource,
      nonce,
      resourceBaseUri: buildResourceBaseUri(webview, document),
      place,
      name: workspace.asRelativePath(document.uri).slice(-MAX_NAME_LENGTH),
      takeFocus,
      ...assetUris,
    });
  }
}
