// Webview half of view-state persistence: hold the host's one-shot restore until
// the first Document has been applied, apply it once (selection + fold effects,
// never a document change), then keep the host's copy current with debounced
// saves. The host stores the saves in workspaceState keyed by document URI
// (extension/session/view-state-store.ts); see codec.ts for the wire shape.
//
// Why a gate instead of host ordering: the host posts `view-state-restore` on
// `ready`, but the seed Document is not guaranteed by then (the host drops the
// seed while its write lock is held and resyncs later), so only the webview
// knows when there is a document to restore onto.
//
// Why the restore is skipped after any interaction: a restore that lands after
// the user typed, clicked, scrolled or folded would yank the view away from
// what they are doing. The latch is one-way and also invalidates an in-flight
// scroll correction, so a wheel during the correction is never reverted.
//
// Scroll is positioned by a token-guarded correction loop, never by a
// `scrollIntoView` effect: CodeMirror keeps a queued scroll target until a later
// measure and applies it even after a wheel input, so no restore-driven scroll
// may sit outside the token's control. Each step is rAF → requestMeasure; a step
// is never chained from inside a `write`, because CodeMirror runs request writes
// before its own scroll-anchor adjustment.
//
// Scroll capture rides the visible-edge recovery plugin (`onCapture`): it fires
// only while unfrozen, visible and with live width, so hidden / mid-reflow /
// teardown geometry (scrollTop reads 0 while hidden) can never overwrite the
// last visible position.
//
// Each capture also arms a deferred re-read. Recovery's scroll listener runs
// before CodeMirror's own, and CodeMirror measures synchronously in its
// listener, so the synchronous capture can read the previous height map: a
// scroll that brings estimated content (a table widget) into the render margin
// changes the heights above the viewport with no further scroll event. The
// re-read (rAF → requestMeasure read) recomputes the pair after the next measure
// cycle that runs the request. It is dropped, never re-armed, when a newer
// capture, a restore, a freeze or destruction intervened (capture generation +
// recovery's freeze epoch). Accepted limit: a flush in the frame or two between
// a capture and its re-read saves the pre-measure pair.
//
// Pure side channel: nothing here enters the reducer, edit-sync or the host
// write lock, and nothing touches the webview state bag.
import { foldable, foldEffect, forceParsing, syntaxTree, unfoldEffect } from "@codemirror/language";
import { Annotation, type Extension, Transaction } from "@codemirror/state";
import { type EditorView, type PluginValue, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import type { ViewStateWire } from "../../../shared/protocol.js";
import { canCaptureScroll, captureEpoch } from "../visible-edge-recovery.js";
import {
  captureViewState,
  hashDoc,
  NATIVE_TOP_SCROLL,
  planViewStateRestore,
  type ScrollPair,
} from "./codec.js";

/** Trailing debounce for saves. Coalesces caret moves, typing and scrolling;
 *  `flush` (teardown / hide) posts a pending save at once. */
const DEFAULT_DEBOUNCE_MS = 400;

/** Upper bound on correction steps; each one lands the target in the rendered
 *  viewport, so later reads are measured rather than estimated. */
const MAX_CORRECTION_STEPS = 8;

/** Sub-pixel tolerance for "already there" and "same scroll". */
const SCROLL_EPSILON_PX = 0.5;

/** Marks the restore dispatch so its own fold effects do not trip the
 *  interaction latch. */
const restoreAnnotation = Annotation.define<boolean>();

const MODIFIER_KEYS = new Set(["Shift", "Control", "Alt", "Meta"]);

export type ViewStatePersistence = {
  /** Mount on the editor: interaction latch, save triggers, anchor mapping. */
  extension: Extension;
  /** Pass to `quollVisibleEdgeRecovery({ onCapture })`: rolling scroll capture. */
  onCapture(view: EditorView): void;
  /** The host's restore (once per webview lifetime; `null` = nothing stored). */
  receive(view: EditorView, saved: ViewStateWire | null): void;
  /** The shell applied a host Document. The restore waits for the first one. */
  documentApplied(view: EditorView): void;
  /** A non-transaction interaction (remote caret handoff). */
  markInteracted(): void;
  /** Teardown / hide: post a pending save now. */
  flush(): void;
  /** Resolves once the restore is finished: applied and its scroll correction
   *  completed or cancelled, or skipped. */
  restoreSettled(): Promise<void>;
  /** The scroll pair the next save will carry (tests and diagnostics). */
  lastScroll(): ScrollPair;
};

function sameScroll(a: ScrollPair, b: ScrollPair): boolean {
  return a.anchor === b.anchor && Math.abs(a.offset - b.offset) <= SCROLL_EPSILON_PX;
}

function sameWire(a: ViewStateWire, b: ViewStateWire): boolean {
  return (
    a.docLength === b.docLength &&
    a.docHash === b.docHash &&
    a.anchor === b.anchor &&
    a.head === b.head &&
    sameScroll(
      { anchor: a.scrollAnchor, offset: a.scrollOffset },
      { anchor: b.scrollAnchor, offset: b.scrollOffset }
    ) &&
    a.folds.length === b.folds.length &&
    a.folds.every((f, i) => f[0] === b.folds[i][0] && f[1] === b.folds[i][1])
  );
}

/** The capture formula: the line block at the viewport top and the signed
 *  distance from its top to the viewport top (negative inside the top inset).
 *  Callers gate on eligibility; this only reads. */
function readScrollPair(view: EditorView): ScrollPair {
  const h = view.scrollDOM.getBoundingClientRect().top - view.documentTop;
  const block = view.lineBlockAtHeight(Math.max(0, h));
  return { anchor: block.from, offset: h - block.top };
}

export function createViewStatePersistence(opts: {
  /** Deliver one save; `false` when the transport refused it (kept pending). */
  post: (state: ViewStateWire) => boolean;
  /** Budget for the one forced parse before fold ranges are validated. */
  parseBudgetMs: number;
  debounceMs?: number;
}): ViewStatePersistence {
  const debounceMs = opts.debounceMs ?? DEFAULT_DEBOUNCE_MS;

  let view: EditorView | null = null;
  let destroyed = false;
  let received = false;
  let saved: ViewStateWire | null = null;
  let documentSeen = false;
  let gateOpened = false;
  let interacted = false;
  let savingEnabled = false;
  let lastScroll: ScrollPair = NATIVE_TOP_SCROLL;
  // A restore correction is in flight: `lastScroll` holds the planned pair and
  // capture is paused so the correction's own scroll events are not recorded.
  let capturePaused = false;
  // Bumped to invalidate an in-flight correction.
  let token = 0;
  // Bumped on every accepted capture, on the restore dispatch and on destroy:
  // a deferred re-read stores its pair only if no such event intervened.
  let generation = 0;
  // rAF id of the armed re-read; 0 when none. Each capture cancels and
  // re-arms it, so the latest capture always owns a live re-read.
  let rereadFrame = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let pending = false;
  let lastPosted: ViewStateWire | null = null;
  // Saved folds a budget-limited parse could not verify at restore: kept in
  // every save so an unfinished parse never erases them, and retried as the
  // parser advances (applied once `foldable` verifies them, dropped once the
  // tree proves them invalid). Retired on any interaction (which includes a
  // user fold/unfold) and on a document change, so they never outlive the
  // user's own choices or the text they were saved against.
  let carriedFolds: [number, number][] = [];

  let resolveSettled: () => void = () => {};
  const settled = new Promise<void>((resolve) => {
    resolveSettled = resolve;
  });

  const clearTimer = (): void => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const postNow = (): void => {
    clearTimer();
    pending = false;
    if (view === null || !savingEnabled) {
      return;
    }
    const state = captureViewState(view.state, lastScroll, carriedFolds);
    if (lastPosted !== null && sameWire(state, lastPosted)) {
      return;
    }
    let delivered = false;
    try {
      delivered = opts.post(state);
    } catch (err) {
      console.warn("[quoll] view-state save failed", err);
    }
    if (delivered) {
      lastPosted = state;
    } else {
      // Not delivered: keep it pending so the next save or flush retries, and
      // leave lastPosted alone so the retry is not deduped away.
      pending = true;
    }
  };

  const scheduleSave = (): void => {
    if (!savingEnabled || destroyed) {
      return;
    }
    pending = true;
    clearTimer();
    timer = setTimeout(() => {
      timer = null;
      postNow();
    }, debounceMs);
  };

  const setLastScroll = (pair: ScrollPair): void => {
    if (pair.anchor === lastScroll.anchor && pair.offset === lastScroll.offset) {
      return;
    }
    lastScroll = pair;
    scheduleSave();
  };

  /** End an in-flight correction (interaction, destroy). Capture resumes
   *  synchronously: a wheel's scroll event can arrive before the next frame.
   *  `lastScroll` still holds the planned pair, which the viewport may never
   *  have reached (a click before the first correction write fires no scroll
   *  event), so a live cancel also arms the deferred re-read: the reached
   *  position replaces the planned one after the next measure, under the
   *  re-read's usual guards. */
  const invalidate = (): void => {
    token += 1;
    if (capturePaused) {
      capturePaused = false;
      resolveSettled();
      if (!destroyed && view !== null) {
        generation += 1;
        armReread(view);
      }
    }
  };

  const cancelReread = (): void => {
    if (rereadFrame !== 0) {
      cancelAnimationFrame(rereadFrame);
      rereadFrame = 0;
    }
  };

  const armReread = (v: EditorView): void => {
    cancelReread();
    const myGeneration = generation;
    const myEpoch = captureEpoch(v);
    const valid = (rv: EditorView): boolean =>
      myGeneration === generation &&
      myEpoch === captureEpoch(rv) &&
      !destroyed &&
      !capturePaused &&
      canCaptureScroll(rv) &&
      rv.scrollDOM.clientHeight > 0;
    rereadFrame = requestAnimationFrame(() => {
      rereadFrame = 0;
      if (!valid(v)) {
        return;
      }
      v.requestMeasure({
        read(rv) {
          if (valid(rv)) {
            setLastScroll(readScrollPair(rv));
          }
        },
      });
    });
  };

  const noteInteraction = (): void => {
    interacted = true;
    invalidate();
    if (carriedFolds.length > 0) {
      carriedFolds = [];
      scheduleSave();
    }
  };

  /** Re-check the carried folds against a tree that has advanced. Runs outside
   *  the plugin update (a dispatch inside an update throws). */
  const retryCarriedFolds = (v: EditorView): void => {
    if (destroyed || carriedFolds.length === 0) {
      return;
    }
    const state = v.state;
    const parsedTo = syntaxTree(state).length;
    const head = state.selection.main.head;
    const verified: { from: number; to: number }[] = [];
    const keep: [number, number][] = [];
    for (const [from, to] of carriedFolds) {
      if (to > state.doc.length) {
        continue;
      }
      const line = state.doc.lineAt(from);
      const range = foldable(state, line.from, line.to);
      if (range !== null && range.from === from && range.to === to) {
        // A fold over the caret would hide it: drop it instead.
        if (!(from < head && head < to)) {
          verified.push({ from, to });
        }
      } else if (to > parsedTo) {
        keep.push([from, to]);
      }
    }
    const changed = keep.length !== carriedFolds.length;
    carriedFolds = keep;
    if (verified.length > 0) {
      verified.sort((a, b) => a.from - b.from || b.to - a.to);
      v.dispatch({
        effects: verified.map((r) => foldEffect.of(r)),
        annotations: [Transaction.addToHistory.of(false), restoreAnnotation.of(true)],
      });
    } else if (changed) {
      scheduleSave();
    }
  };

  const complete = (myToken: number): void => {
    if (myToken !== token || view === null) {
      return;
    }
    const v = view;
    requestAnimationFrame(() => {
      if (myToken !== token || destroyed) {
        return;
      }
      v.requestMeasure({
        read(rv) {
          if (myToken !== token || destroyed) {
            return;
          }
          if (canCaptureScroll(rv) && rv.scrollDOM.clientHeight > 0) {
            const observed = readScrollPair(rv);
            capturePaused = false;
            token += 1;
            // Post only when the observed pair differs from what was saved.
            if (!sameScroll(observed, lastScroll)) {
              lastScroll = observed;
              postNow();
            } else {
              lastScroll = observed;
            }
          } else {
            capturePaused = false;
            token += 1;
          }
          resolveSettled();
        },
      });
    });
  };

  const correctionStep = (myToken: number, step: number): void => {
    const v = view;
    if (v === null) {
      return;
    }
    requestAnimationFrame(() => {
      if (myToken !== token || destroyed) {
        return;
      }
      v.requestMeasure<number | null>({
        read(rv) {
          if (myToken !== token || destroyed) {
            return null;
          }
          const { anchor, offset } = lastScroll;
          const block = rv.lineBlockAt(Math.min(anchor, rv.state.doc.length));
          // A positive offset is clamped inside the block, which may have
          // shrunk at a wider window; a negative one targets the top inset.
          const off = offset > 0 ? Math.min(offset, Math.max(0, block.height - 1)) : offset;
          return rv.documentTop + block.top + off - rv.scrollDOM.getBoundingClientRect().top;
        },
        write(delta, wv) {
          if (myToken !== token || destroyed || delta === null) {
            return;
          }
          if (Math.abs(delta) <= SCROLL_EPSILON_PX) {
            complete(myToken);
            return;
          }
          const before = wv.scrollDOM.scrollTop;
          wv.scrollDOM.scrollTop = before + delta;
          const stuck = wv.scrollDOM.scrollTop === before;
          if (stuck || step + 1 >= MAX_CORRECTION_STEPS) {
            complete(myToken);
            return;
          }
          correctionStep(myToken, step + 1);
        },
      });
    });
  };

  const apply = (v: EditorView): void => {
    gateOpened = true;
    if (interacted) {
      savingEnabled = true;
      scheduleSave();
      resolveSettled();
      return;
    }
    if (saved === null) {
      savingEnabled = true;
      resolveSettled();
      return;
    }
    try {
      // Parse only when there are folds to validate against the tree, and only
      // when the saved state matches this document (otherwise every fold is
      // dropped regardless of the tree).
      let parsedTo = v.state.doc.length;
      if (
        saved.folds.length > 0 &&
        saved.docLength === v.state.doc.length &&
        saved.docHash === hashDoc(v.state.doc)
      ) {
        if (!forceParsing(v, v.state.doc.length, opts.parseBudgetMs)) {
          parsedTo = syntaxTree(v.state).length;
        }
      }
      const plan = planViewStateRestore(v.state, saved, parsedTo);
      carriedFolds = plan.unresolved;
      lastScroll = plan.scroll;
      capturePaused = true;
      generation += 1;
      token += 1;
      const myToken = token;
      v.dispatch({
        ...(plan.selection !== null ? { selection: plan.selection } : {}),
        effects: plan.folds,
        annotations: [Transaction.addToHistory.of(false), restoreAnnotation.of(true)],
      });
      savingEnabled = true;
      // The observable "restore applied" signal, carrying the planned scroll.
      postNow();
      correctionStep(myToken, 0);
    } catch (err) {
      console.warn("[quoll] view-state restore failed", err);
      savingEnabled = true;
      if (capturePaused) {
        capturePaused = false;
        token += 1;
      }
      resolveSettled();
    }
  };

  const tryOpenGate = (v: EditorView): void => {
    if (gateOpened || destroyed || !received || !documentSeen) {
      return;
    }
    apply(v);
  };

  class ViewStatePlugin implements PluginValue {
    private readonly onInput = (): void => noteInteraction();
    private readonly onKeyDown = (event: KeyboardEvent): void => {
      if (!MODIFIER_KEYS.has(event.key)) {
        noteInteraction();
      }
    };

    constructor(private readonly v: EditorView) {
      view = v;
      const listen = { capture: true, passive: true } as const;
      v.dom.addEventListener("pointerdown", this.onInput, listen);
      v.dom.addEventListener("wheel", this.onInput, listen);
      v.dom.addEventListener("touchstart", this.onInput, listen);
      v.dom.addEventListener("keydown", this.onKeyDown, listen);
    }

    update(u: ViewUpdate): void {
      let foldChanged = false;
      for (const tr of u.transactions) {
        const ownRestore = tr.annotation(restoreAnnotation) === true;
        const folds = tr.effects.some((e) => e.is(foldEffect) || e.is(unfoldEffect));
        if (folds) {
          foldChanged = true;
        }
        if (!ownRestore && (tr.annotation(Transaction.userEvent) !== undefined || folds)) {
          noteInteraction();
        }
      }
      if (
        carriedFolds.length > 0 &&
        !u.docChanged &&
        syntaxTree(u.state) !== syntaxTree(u.startState)
      ) {
        const v = u.view;
        queueMicrotask(() => retryCarriedFolds(v));
      }
      if (u.docChanged) {
        carriedFolds = [];
        const anchor = u.changes.mapPos(lastScroll.anchor);
        if (anchor !== lastScroll.anchor) {
          lastScroll = { anchor, offset: lastScroll.offset };
        }
      }
      if (u.selectionSet || u.docChanged || foldChanged) {
        scheduleSave();
      }
    }

    destroy(): void {
      destroyed = true;
      generation += 1;
      cancelReread();
      invalidate();
      clearTimer();
      resolveSettled();
      const listen = { capture: true } as const;
      this.v.dom.removeEventListener("pointerdown", this.onInput, listen);
      this.v.dom.removeEventListener("wheel", this.onInput, listen);
      this.v.dom.removeEventListener("touchstart", this.onInput, listen);
      this.v.dom.removeEventListener("keydown", this.onKeyDown, listen);
    }
  }

  return {
    extension: ViewPlugin.define((v) => new ViewStatePlugin(v)),
    onCapture(v) {
      if (destroyed || capturePaused) {
        return;
      }
      // Apply a queued scrollIntoView before reading documentTop.
      v.lineBlockAtHeight(0);
      setLastScroll(readScrollPair(v));
      generation += 1;
      armReread(v);
    },
    receive(v, state) {
      if (received) {
        return;
      }
      received = true;
      saved = state;
      tryOpenGate(v);
    },
    documentApplied(v) {
      documentSeen = true;
      tryOpenGate(v);
    },
    markInteracted() {
      noteInteraction();
    },
    flush() {
      if (view === null || destroyed || !savingEnabled) {
        return;
      }
      const v = view;
      // The one teardown geometry read: the view moved without a captured
      // scroll event yet (a remote-caret reveal applied in a measure whose
      // scroll event has not been delivered). Only while no correction is in
      // flight, only from native top, only with live geometry.
      if (
        !capturePaused &&
        lastScroll.anchor === NATIVE_TOP_SCROLL.anchor &&
        lastScroll.offset === NATIVE_TOP_SCROLL.offset &&
        canCaptureScroll(v) &&
        v.scrollDOM.clientHeight > 0
      ) {
        v.lineBlockAtHeight(0);
        if (v.scrollDOM.scrollTop > 0) {
          lastScroll = readScrollPair(v);
          pending = true;
        }
      }
      if (pending) {
        postNow();
      }
    },
    restoreSettled() {
      return settled;
    },
    lastScroll() {
      return lastScroll;
    },
  };
}
