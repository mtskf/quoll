// Host-side status-bar + caret-handoff WIRING for QuollEditorPanel. The pure
// pieces live in status-bar.ts (formatters + StatusBarController) and
// caret-handoff.ts (clampCaret) and editor-switch-caret.ts (the module-level
// switch-caret store); this module owns the VS Code wiring AROUND them — the
// StatusBarController instance, the per-panel mutable locals declared at the
// top of createCaretHandoffWiring, applyCaretToTextEditor,
// the onDidChangeTextEditorSelection + onDidChangeActiveTextEditor caret
// trackers, the active-edge half of onDidChangeViewState (status-bar show/hide +
// caret-apply), and the switchCaret one-shot restore. It imports vscode
// (mirroring context-handoff-wiring.ts / revert-rescue-wiring.ts) because the
// status-bar drive + TextEditor selection mutation IS this slice's substance.
//
// PURE SIDE CHANNEL vs the reducer: none of this enters the host-session core or
// the write lock, and none mutates the document. The ONE core touch —
// onDidChangeViewState's `viewStateVisible` resync dispatch — is INJECTED
// (dispatchViewStateVisible) so the factory owns the whole handler while the
// reducer dispatch stays the panel's; the webview `caret-apply` post is likewise
// injected (postCaretApply). EVERY mutable local in this factory is
// function-scoped (one per createCaretHandoffWiring call = one per panel),
// NEVER module-level — a top-level `let` would share caret/selection/count
// state across every open document. The invariant is over the whole set: a
// local added to that block inherits it without amending this comment. The one
// cross-panel fact — which same-uri panel the user last activated — lives in
// caret-handoff-owner.ts, keyed by uri, never as a local here.
//
// The vscode-free pieces stay pinned by status-bar.test.ts / caret-handoff.test.ts
// / editor-switch-caret.test.ts; the end-to-end behaviour by the
// status-bar-active-edge / caret-handoff / two-panel-config-caret /
// two-panel-same-uri-caret / toggle-editor-in-place-swap / remember-last-editor-surface e2e, which this only
// re-wires.

import type { TextDocument, TextEditor, WebviewPanel } from "vscode";
import { Position, Range, Selection, window } from "vscode";
import { createTrailingDebounce } from "../session/document-change-debounce.js";
import {
  createStatusBarController,
  formatLanguageLabel,
  resolveSeedCaret,
  type StatusBarSlots,
} from "../status-bar.js";
import { formatCaretPosition, formatDocumentStats } from "../status-bar-text.js";
import { isRequestedSelection } from "../surface/quoll-return.js";
import { type Caret, clampCaret } from "./caret-handoff.js";
import {
  claimCaretHandoff,
  mayApplyCaretHandoff,
  releaseCaretHandoff,
} from "./caret-handoff-owner.js";

// Quiet period after the last documentChanged before the count slot rescans.
// The scan is O(document) on the extension host: about 2.5 ms at 100 KB and
// 27 ms at 1 MB (PERF-log "PERF-02"), and for Japanese, which needs a word
// segmenter, about 27 ms at 100,000 characters and 270 ms at 1,000,000 (VS Code
// 1.94's runtime). So it stays off every edit-sync flush: the cost moves to one
// scan after typing pauses, it is not removed. The panel also scans once when it
// opens, and at once when it becomes active with a change not counted yet.
const COUNT_REFRESH_DEBOUNCE_MS = 500;

export interface CaretHandoffWiringDeps {
  readonly document: TextDocument;
  readonly webviewPanel: WebviewPanel;
  readonly statusBarSlots: StatusBarSlots;
  readonly switchCaret: Caret | null;
  readonly isDisposed: () => boolean;
  readonly postCaretApply: (caret: Caret) => void;
  readonly dispatchViewStateVisible: () => void;
  /** Read-and-clear the reveal-caret suppression latch (reveal-caret-suppression.ts).
   *  True on the FIRST activeEditorSub firing after the context-handoff reveal
   *  armed it — the tracker then skips the caret apply so the reveal's line-range
   *  selection survives. False (the common case) → the caret is applied as before. */
  readonly consumeRevealCaretSuppression: () => boolean;
  /** True while a text tab for this file is about to give way to this Quoll tab
   *  (quoll-return.ts). Then only a position somebody asked for is carried over;
   *  otherwise this panel keeps its caret and scroll as they are. */
  readonly isReturningToQuoll: () => boolean;
  /** True while a dead tab of this file is replaced (dead-tabs.ts). A text editor
   *  that becomes active then is Quoll's own bridge: nobody went there, and nobody
   *  asked for its position. */
  readonly isReplacingDeadTab: () => boolean;
}

export interface CaretHandoffWiring {
  getCaret(): Caret | null;
  /** Best-effort: never throws (a failed restore is logged and dropped). */
  applyCaretToTextEditor(editor: TextEditor, caret: Caret): void;
  reportCaret(report: { line: number; character: number; selectedChars: number }): void;
  applySwitchCaretOnReady(): void;
  /** Schedule a re-scan of the live document text into the word / character
   *  count slot, trailing-debounced (COUNT_REFRESH_DEBOUNCE_MS) so a burst of
   *  edits scans once after it pauses. Driven by the panel's `documentChanged`
   *  fire so the count tracks edits without its own listener. That fire is
   *  immediate while the write lock is held (Quoll's own edit-sync flush, or an
   *  external edit racing the apply→settle window), already coalesced for
   *  lock-free external writers, and immediate (lock-free) on the rare
   *  alive-revert-rescue restore-FAILURE fallback — routing in
   *  revert-rescue-wiring.ts's `onDocumentChange`. This debounce keeps the O(n)
   *  scan off all of them, the flush path in particular. */
  refreshCount(): void;
  /** Drop this panel's claim in the per-uri handoff-owner registry so a
   *  surviving same-uri panel takes over. Idempotent and never throws; the
   *  panel calls it on dispose ahead of its fallible disposables loop, and
   *  dispose() calls it again. */
  releaseHandoffClaim(): void;
  dispose(): void;
}

export function createCaretHandoffWiring(deps: CaretHandoffWiringDeps): CaretHandoffWiring {
  const { document, webviewPanel, statusBarSlots, switchCaret } = deps;
  const uriString = document.uri.toString();
  // This panel's identity in the per-uri handoff-owner registry.
  const ownerToken = {};

  // ONE per-panel last-known caret (0-based, VS Code Position convention).
  // Per panel, not per document: a split can put two panels on one uri, and
  // caret-handoff-owner.ts picks which one applies. Written by BOTH the webview
  // caret-report (Quoll active) and onDidChangeTextEditorSelection (text
  // editor active); applied on the activation edge to whichever surface the
  // user switches INTO. null until the first report — nothing to carry yet.
  let lastKnownCaret: Caret | null = null;
  // Primary-selection character count that rode the last `caret-report`, for
  // the status bar's `(N selected)` readout. 0 = no selection. Tracked
  // alongside lastKnownCaret so the active-edge refresh shows the last live
  // count; reset to 0 by the position-only provenances (text-editor selection,
  // text→Quoll switch) where a Quoll selection is no longer authoritative.
  let lastKnownSelectedChars = 0;
  // A caret the same-URI TEXT editor supplied since this panel was last active
  // and that the webview has not been given yet. Set ONLY by the text side (its
  // selection events, and its activation, which captures the native point even
  // when the user does not move); never by `reportCaret` — a late Quoll report
  // after blur/hide must not turn a real handoff into a plain reveal. The active
  // edge posts it as caret-apply and clears it; with none pending, the edge is a
  // plain reveal and posts nothing, so a live webview range (and its
  // `(N selected)`) survives. The ready-path switch caret delivers and clears it.
  let pendingTextCaret: Caret | null = null;
  // Active-edge tracker for the panel. onDidChangeViewState fires on
  // visible/active/focus changes; the caret apply must fire ONCE per
  // inactive→active transition, not on every event. Seeded from the panel's
  // current active state so the first event does not read a false edge.
  let wasActive = webviewPanel.active;
  // One-shot latch for the reverse-switch caret restore (below).
  let switchCaretApplied = false;
  // Document version last scanned into the count slot. Seeded to the current
  // version (the same buffer createStatusBarController seeds `documentText`
  // from below) so an edit-driven refreshCount() whose documentChanged carries
  // an UNCHANGED version skips a byte-identical full-document rescan — mirroring
  // the reducer's version-identical `documentChanged` no-op in host-session-core.
  let lastCountedVersion = document.version;

  // Status-bar parity (src/extension/status-bar.ts). A custom editor is not a
  // TextEditor, so window.activeTextEditor is undefined and VS Code drops ALL
  // of its built-in status-bar items. This host-owned surface reintroduces the
  // subset whose data already flows here — caret position, EOL, a static
  // language label — shown ONLY while THIS panel is active. Pure additive side
  // channel: no core event/state, no write-lock, no reducer touch; it reuses
  // lastKnownCaret / document.eol. selectedChars: 0 — the seed predates any
  // caret-report, so no selection.
  const statusBar = createStatusBarController(
    statusBarSlots,
    { formatCaretPosition, formatDocumentStats },
    {
      view: {
        caret: resolveSeedCaret({ switchCaret, lastKnownCaret }),
        eol: document.eol,
        selectedChars: 0,
      },
      languageLabel: formatLanguageLabel(document.languageId),
      // Seed the word / character count from the current buffer so the slot is
      // populated before the first edit-driven refreshCount().
      documentText: document.getText(),
    }
  );
  // onDidChangeViewState does not fire for the panel's INITIAL active state,
  // so show once here if it opens active; the edge handler owns it thereafter.
  if (webviewPanel.active) {
    statusBar.show();
    claimCaretHandoff(uriString, ownerToken);
  }

  // The SINGLE writer of the count slot after the seed: scan the live text and
  // record the version it reflects, so the count text and lastCountedVersion
  // stay in lockstep. Both the active-edge refresh and refreshCount() route
  // through here, each behind a check that the version is not counted yet.
  // Every scan supersedes a pending debounced one (it reads the same live
  // text), so the active edge's immediate scan cancels the timer here.
  const scanCountSlot = (): void => {
    scheduledCountScan.cancel();
    const version = document.version;
    statusBar.updateCount(document.getText());
    // After the scan: one that throws leaves the version uncounted, so the next
    // active edge tries again.
    lastCountedVersion = version;
  };
  // Trailing scan for refreshCount(). The fire runs from a bare setTimeout,
  // outside VS Code's listener tryCatch, so it must not throw (see
  // document-change-debounce.ts): guarded, and it re-checks disposal and the
  // version at fire time so a scan already done by the active edge is skipped.
  const scheduledCountScan = createTrailingDebounce(COUNT_REFRESH_DEBOUNCE_MS, () => {
    if (deps.isDisposed() || document.version === lastCountedVersion) {
      return;
    }
    try {
      scanCountSlot();
    } catch (err) {
      console.error("[quoll] status bar: the debounced count refresh failed", err);
    }
  });

  // Apply lastKnownCaret to a live text editor for the same document. Clamps
  // to the editor's current document (the webview measured the caret against
  // a possibly-different snapshot) via the pure clampCaret, then sets the
  // selection and reveals it. Echo: setting `editor.selection` fires
  // onDidChangeTextEditorSelection with the SAME (clamped) value, so no flag
  // is needed host-side — the re-store is idempotent.
  //
  // BEST-EFFORT (Codex #3): there is no doc epoch on the caret. If the user
  // typed in Quoll and switched to the text editor inside edit-sync's 300 ms
  // debounce (before the Edit flushed to the TextDocument), the caret was
  // measured against newer content than this TextDocument holds, so the
  // applied position can be off by the un-flushed delta. The clamp guarantees
  // a VALID position (never out of bounds); the residual skew is an accepted
  // limitation of a one-shot handoff with a flat {line, character} state.
  //
  // NEVER throws: a failed caret restore is logged and dropped. The panel's
  // switch-to-text path calls this right before finalizeForwardSwap; a throw
  // would skip the finalize (no outcome recorded in surface memory, Quoll tab
  // never closed) and turn the switch into an abort.
  const applyCaretToTextEditor = (editor: TextEditor, caret: Caret): void => {
    try {
      const doc = editor.document;
      const clamped = clampCaret(caret, doc.lineCount, (line) => doc.lineAt(line).text.length);
      const pos = new Position(clamped.line, clamped.character);
      editor.selection = new Selection(pos, pos);
      editor.revealRange(new Range(pos, pos));
    } catch (err) {
      console.error("[quoll] caret handoff: applying the caret to the text editor failed", err);
    }
  };

  // Track the caret while the DEFAULT text editor for this document is the
  // ACTIVE editor, so a text-editor→Quoll switch carries it. Two guards:
  //   - uri match keeps unrelated editors out.
  //   - `window.activeTextEditor === e.textEditor` (Codex #4) ignores a
  //     selection change in a NON-active split / a programmatic selection set
  //     by another extension on the same uri — only the editor the user is
  //     actually in should define the caret to carry.
  // Pure side channel — never the reducer.
  const selectionSub = window.onDidChangeTextEditorSelection((e) => {
    if (deps.isDisposed()) {
      return;
    }
    if (e.textEditor.document.uri.toString() !== uriString) {
      return;
    }
    if (window.activeTextEditor !== e.textEditor) {
      return;
    }
    if (deps.isReplacingDeadTab() || (deps.isReturningToQuoll() && !isRequestedSelection(e.kind))) {
      return;
    }
    const active = (e.selections[0] ?? e.textEditor.selection).active;
    lastKnownCaret = { line: active.line, character: active.character };
    pendingTextCaret = lastKnownCaret;
    // Position-only provenance: the text editor owns its own selection
    // readout, so Quoll's `(N selected)` count is no longer authoritative.
    // Reset so the active-edge refresh does not surface a stale count when
    // the user switches back into Quoll (it re-reports its live selection).
    lastKnownSelectedChars = 0;
  });

  // Quoll→text-editor handoff: when the default text editor for THIS document
  // becomes the active editor, apply lastKnownCaret to it. A custom editor is
  // not a TextEditor, so switching INTO Quoll surfaces here as `undefined`
  // (ignored); switching into the text editor surfaces as a matching-uri
  // editor. Asymmetry is load-bearing — the reverse direction rides
  // onDidChangeViewState below.
  const activeEditorSub = window.onDidChangeActiveTextEditor((editor) => {
    if (deps.isDisposed() || !editor) {
      return;
    }
    if (editor.document.uri.toString() !== uriString) {
      return;
    }
    // This editor is about to give way to Quoll: do not move its caret (that
    // could overwrite a line it was opened at), and do not take its caret over.
    // A requested line arrives as a selection event, handled above.
    if (deps.isReplacingDeadTab() || deps.isReturningToQuoll()) {
      return;
    }
    // Reveal guard: the ⌘⌥K context-handoff reveal just set a line-RANGE
    // selection on THIS editor via showTextDocument (context-handoff-wiring.ts).
    // This tracker fires on a LATER macrotask and would collapse it to the
    // last-known caret. Consume the one-shot latch and skip the apply for that
    // reveal only — an ordinary Quoll→text switch leaves the latch un-armed, so
    // the caret is still restored below. Consumed AFTER the uri match (so an
    // unrelated editor activating first cannot eat the latch) and BEFORE the
    // apply (so the reveal event always clears it, even if no caret is set). The
    // reveal's own range still reaches pendingTextCaret via the selection event.
    if (deps.consumeRevealCaretSuppression()) {
      return;
    }
    // Two Quoll panels on this uri (Split Editor) both match this editor: only
    // the one the user last activated — the one they just left — applies, so a
    // sibling's caret cannot overwrite it. The capture below still runs for
    // every panel; the owner's apply echoes into each one's selectionSub.
    if (lastKnownCaret !== null && mayApplyCaretHandoff(uriString, ownerToken)) {
      applyCaretToTextEditor(editor, lastKnownCaret);
    }
    // Visiting the text editor is a handoff even without a caret move (the
    // apply's echo selection event may not fire when the point is unchanged):
    // capture the native point so the next active edge carries it back.
    // Best-effort like the apply: a throwing editor leaves the state as is.
    try {
      const active = editor.selection.active;
      lastKnownCaret = { line: active.line, character: active.character };
      lastKnownSelectedChars = 0;
      pendingTextCaret = lastKnownCaret;
    } catch (err) {
      console.error("[quoll] caret handoff: reading the text editor caret failed", err);
    }
  });

  // Hidden-webview resync (visible) + caret handoff (active edge).
  //   - Visible: UNCHANGED — when the panel is visible, the core reposts the
  //     current authoritative Document so edits made via the default text
  //     editor (while the rich editor was hidden) land immediately.
  //     Deliberately NOT edge-gated (preserves existing resync semantics).
  //   - Active edge: when the panel transitions inactive→active AND the text
  //     editor supplied a caret since (pendingTextCaret), push it as a one-shot
  //     caret-apply so the caret the user left in the text editor lands in
  //     Quoll. With none pending (a plain reveal — another tab, another Quoll
  //     document, a hide/show) nothing is posted and the webview keeps its
  //     selection. `wasActive` makes this fire ONCE per inactive→active
  //     transition, not on every visible/focus event.
  // ORDERING: post(caret-apply) AFTER dispatch(viewStateVisible). The
  // dispatcher drains SYNCHRONOUSLY (createDrainingDispatcher), so when
  // viewStateVisible posts a Document it reaches webview.postMessage BEFORE
  // this caret-apply → the webview applies the Document first, then the caret
  // (FIFO). In the rare deferred-Document edge (write-lock held
  // → no Document posted now), caret-apply lands first; a later
  // reseed re-captures the CURRENT selection in applyDocument (prevSelection),
  // so the carried caret survives (clamped) — same mid-edit-reseed class
  // already handled there (Codex #2, verified by the side-effect review).
  const viewStateSub = webviewPanel.onDidChangeViewState((e) => {
    if (deps.isDisposed()) {
      return;
    }
    const panel = e.webviewPanel;
    const enteringActive = panel.active && !wasActive;
    wasActive = panel.active;
    if (enteringActive) {
      claimCaretHandoff(uriString, ownerToken);
    }
    // A handoff's caret-apply (posted below) collapses any webview selection
    // (it carries a single point, and the webview suppresses the echo
    // caret-report), so adopt the carried caret and zero the count before the
    // refresh. A plain reveal posts nothing: the webview keeps its selection,
    // so the last reported caret and count stay as they are.
    const handoff = enteringActive ? pendingTextCaret : null;
    if (handoff !== null) {
      pendingTextCaret = null;
      lastKnownCaret = handoff;
      lastKnownSelectedChars = 0;
    }
    // Status-bar parity is bound to the ACTIVE edge (native items track the
    // active editor). Refresh caret + EOL before showing so a change made
    // while inactive is reflected; hide on the inactive edge.
    if (panel.active) {
      statusBar.update({
        caret: lastKnownCaret ?? { line: 0, character: 0 },
        eol: document.eol,
        selectedChars: lastKnownSelectedChars,
      });
      // Refresh the count too: bind it to the active edge like caret/EOL so the
      // slot is authoritative whenever the panel is shown, independent of
      // whether an edit-driven refreshCount() happened to fire while inactive.
      // Skipped when the slot already shows this version: the scan blocks the
      // extension host, and switching tabs must not pay for it again.
      if (document.version !== lastCountedVersion) {
        scanCountSlot();
      }
      statusBar.show();
    } else {
      statusBar.hide();
    }
    if (panel.visible) {
      deps.dispatchViewStateVisible();
    }
    if (handoff !== null) {
      deps.postCaretApply(handoff);
    }
  });

  return {
    getCaret(): Caret | null {
      return lastKnownCaret;
    },
    applyCaretToTextEditor,
    reportCaret({ line, character, selectedChars }): void {
      // Self-guard on dispose (mirrors context-handoff-wiring's public arms).
      // Redundant with the panel's top-of-handleInbound guard today, but this
      // is now a public side-effect surface (status-bar update) — a future
      // caller must not drive it post-dispose. No behavioural change: the only
      // current caller (the `caret-report` case) already runs pre-dispose.
      if (deps.isDisposed()) {
        return;
      }
      // Pure side channel: store the webview's latest caret for the
      // Quoll→text-editor handoff. The protocol validator already bounded the
      // coordinates; they are re-clamped at apply time.
      lastKnownCaret = { line, character };
      lastKnownSelectedChars = selectedChars;
      // Live-refresh the status bar caret readout (harmless while hidden —
      // the item is only visible on the active edge). EOL re-read each time
      // so a mid-session EOL change surfaces without its own listener. A
      // non-empty selection appends ` (N selected)`.
      statusBar.update({ caret: lastKnownCaret, eol: document.eol, selectedChars });
    },
    refreshCount(): void {
      // Self-guard on dispose (mirrors the other public arms) — this is a public
      // side-effect surface driven from the panel's documentChanged path.
      if (deps.isDisposed()) {
        return;
      }
      // Version-advance guard: refreshCount rides EVERY documentChanged fire, but
      // VS Code emits empty onDidChangeTextDocument events carrying an UNCHANGED
      // version on dirty/save transitions (near-continuous under autosave). A
      // same-version scan produces byte-identical count text, so skip it — the
      // O(n) getText() + word-count rescan is pure waste. Same design as the
      // reducer's version-identical `documentChanged` no-op (host-session-core).
      if (document.version === lastCountedVersion) {
        return;
      }
      scheduledCountScan.schedule();
    },
    releaseHandoffClaim(): void {
      releaseCaretHandoff(uriString, ownerToken);
    },
    applySwitchCaretOnReady(): void {
      // Self-guard on dispose (mirrors context-handoff-wiring's public arms).
      // Redundant with the panel's top-of-handleInbound guard today, but this
      // is a public side-effect surface (status-bar update + caret-apply post).
      // No behavioural change: the only current caller (the `ready` case) runs
      // pre-dispose.
      if (deps.isDisposed()) {
        return;
      }
      // Reverse switch caret restore. A REVERSE-created panel is fresh (no
      // pending edit, no write-lock), so the ready dispatch posts the seed
      // Document synchronously and this selection-only caret-apply lands
      // AFTER it (FIFO). Pure side channel (no reducer/write-lock). One-shot
      // so a webview reload does not re-fire.
      if (switchCaret === null || switchCaretApplied) {
        return;
      }
      switchCaretApplied = true;
      // The stashed toggle caret is now the last-known caret: keep it in
      // lastKnownCaret so the status bar's active-edge refresh and the reverse
      // Quoll→text handoff read the applied position (the webview suppresses the
      // echo caret-report, so no follow-up report arrives to refresh it).
      lastKnownCaret = switchCaret;
      // The switch places a collapsed caret — no selection to carry.
      lastKnownSelectedChars = 0;
      // The stash IS the text editor's caret, delivered here: nothing is left
      // for a later active edge to carry.
      pendingTextCaret = null;
      statusBar.update({ caret: switchCaret, eol: document.eol, selectedChars: 0 });
      deps.postCaretApply(switchCaret);
    },
    dispose(): void {
      // The claim release goes first, and that order matters: it cannot throw,
      // while a status-bar slot below can, and a release placed after it would
      // then be skipped, stranding a dead owner that blocks every surviving
      // same-uri panel. (The panel already released it ahead of its own
      // disposables loop; this repeat is a no-op then, and covers a direct
      // dispose.) Then statusBar — preserving the pre-refactor relative teardown
      // order (the inline `statusBar.dispose()` was `disposables[0]`, torn down
      // before the three caret listeners). That order is kept as is, not
      // because it is free: a throwing slot skips the three unsubscribes below,
      // leaving the listeners registered. They stay inert only through the
      // `deps.isDisposed()` guard, which this method does not set: the panel
      // sets its disposed flag before teardown, and a direct caller relying on
      // the callbacks staying inert after a slot throw must do the same.
      releaseCaretHandoff(uriString, ownerToken);
      // Cannot throw either; ahead of the slots so a throwing slot cannot leave
      // a pending count scan armed.
      scheduledCountScan.cancel();
      statusBar.dispose();
      selectionSub.dispose();
      activeEditorSub.dispose();
      viewStateSub.dispose();
    },
  };
}
