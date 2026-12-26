// Webview UI / protocol state reducer.
//
// Why a hand-rolled reducer (and not Jotai/Zustand/Redux): the state
// surface is tiny (eight fields) and the transitions encode the protocol
// invariants (docVersion monotonicity, single-flight Edit, save-policy
// gating). Keeping the spec inside an ~80-line pure function means there
// is no third-party store to migrate when its maintainer disappears.
//
// Why every field is `readonly` and the seed is frozen: state moves ONLY
// by `state = reducer(state, action)` at the shell's single dispatch site,
// so a field write is always a bug. `readonly` makes that bug a compile
// error, and `Object.freeze(initialState)` makes it a runtime throw —
// `initialState` is a module-level singleton shared by every mount in the
// realm, so one stray write would poison every later mount, not just the
// one that made it. Mirrors the host counterpart `HostSessionState`
// (host-session-core.ts), which is readonly throughout.
//
// Why content is NOT here: CodeMirror's EditorState owns the document
// body inside the webview (the CM EditorView mounted by editor.ts).
// Mirroring it in reducer state would require a sync invariant that
// fights for authority with EditorState. The reducer instead carries
// the small UI/protocol metadata that feeds the render.

import type { ThemeKind } from "../shared/protocol.js";

export type WebviewState = {
  /** True once the webview has accepted at least one Document from the host. */
  readonly ready: boolean;
  /** Last host-issued Document.docVersion. The webview never mints this — it
   *  echoes the value back as `baseDocVersion` on outgoing Edit messages so
   *  the host can detect stale-base edits with a single equality check. */
  readonly docVersion: number;
  readonly theme: ThemeKind;
  /** Host-authoritative write capability. When false, post-edit transitions
   *  are dropped at the reducer so read-only / virtual documents do not
   *  emit Edit messages the host would reject anyway. */
  readonly canWrite: boolean;
  /** Single-flight invariant: at most one Edit pending at any time. Set
   *  true by a successful post-edit dispatch, cleared by the next non-stale
   *  Document the host produced AFTER judging that Edit (see the `document`
   *  action's `editPending`). */
  readonly editInFlight: boolean;
  /** Most recent send-side failure — dispatched when postMessage throws
   *  (closed MessagePort, structuredClone error, host throttle) during
   *  a post-edit call, or when the document exceeds the wire size limit.
   *  Blocks further post-edit transitions until cleared by the next
   *  non-stale Document or a local-edit-attempt retry. */
  readonly sendFailure: string | null;
  /** Can this page keep a copy of text no host has confirmed (kept-text.ts)?
   *  While it cannot, a banner says so; editing goes on. */
  readonly canStore: boolean;
  /** No message from the host for a while (host-pulse.ts). Until the next one a
   *  banner says so, and the editor takes no input (cm/host-lock.ts). */
  readonly hostLost: boolean;
};

export type Action =
  | {
      readonly type: "document";
      readonly docVersion: number;
      readonly canWrite: boolean;
      readonly themeKind: ThemeKind;
      /** Identity-transition adoption (S3b): when true, bypass the stale
       *  two-comparison drop and adopt this Document unconditionally. A new host
       *  session (fresh epochGeneration) legitimately restarts at a LOWER
       *  docVersion; version ordering is meaningful only within one generation.
       *  The shell computes this (via edit-sync's `isIdentityTransition`) and
       *  threads it here so the reducer's inlined copy of the stale guard cannot
       *  re-drop the adoption and strand the webview permanently deaf to the
       *  live host. Absent/false on ordinary same-generation Documents. */
      readonly adopt?: boolean;
      /** The Document was produced before the host judged the in-flight Edit
       *  (`settledEditId` below its id), so it is not that Edit's answer: keep
       *  `editInFlight`. Computed by edit-sync (`onHostSnapshot`'s return).
       *  Never raises the flag; absent/false clears it. */
      readonly editPending?: boolean;
    }
  | { readonly type: "theme"; readonly themeKind: ThemeKind }
  | { readonly type: "post-edit" }
  | { readonly type: "send-failure"; readonly message: string }
  | { readonly type: "can-store"; readonly canStore: boolean }
  | { readonly type: "host-lost"; readonly hostLost: boolean }
  | {
      /** Next user keystroke after a failed send attempt
       *  (sendFailure != null). Clears the gate so the debounced
       *  flush can retry — the next post-edit dispatch will re-arm
       *  editInFlight and post a fresh Edit. The editor's docChanged
       *  handler ALSO calls sync.discardBuffer() before dispatching so
       *  the synchronous `onReducerCommit → replayIfNeeded` chain does
       *  not post stale pre-failure buffered bytes (see editor.ts and
       *  edit-sync.ts for the pair contract). No-op when sendFailure
       *  is already null so per-keystroke dispatches are cheap. */
      readonly type: "local-edit-attempt";
    };

/** The seed every mount starts from. Frozen, not merely `readonly`: the
 *  `readonly` fields are erased at runtime, and this ONE object is shared by
 *  every shell in the realm, so the freeze is what stops a stray write from
 *  leaking into later mounts. Transitions never write through it — the
 *  reducer always returns a fresh object. */
export const initialState: WebviewState = Object.freeze({
  ready: false,
  docVersion: 0,
  theme: "dark",
  canWrite: false,
  editInFlight: false,
  sendFailure: null,
  canStore: true,
  hostLost: false,
});

/** Save-policy gate: does the current UI/protocol state PERMIT the webview
 *  to post an Edit to the host? This is the POLICY layer only — today the
 *  sole blocker is a send failure (`sendFailure`),
 *  which holds until cleared. Any future warning/error state belongs here.
 *
 *  It deliberately does NOT encode the two MECHANISM gates the reducer's
 *  `post-edit` case also applies — write capability (`canWrite`) and the
 *  single-flight flag (`editInFlight`). Those are enforced independently by
 *  edit-sync: the readOnly Compartment HARD-DROPS readonly changes (so a
 *  readonly doc never buffers) and the single-flight tracker serialises
 *  in-flight Edits. Folding them in here would make edit-sync's readonly
 *  hard-drop AMBIGUOUS — a readonly state would route through `canPost()`'s
 *  soft-buffer arm (`cm/edit-sync.ts` `trySend`) instead of the `!canWrite`
 *  drop, and a held buffer could later replay content that was never
 *  legitimately editable.
 *
 *  SINGLE SOURCE OF TRUTH: consulted by both the reducer's `post-edit` case
 *  and edit-sync's `canPost` (wired through editor.ts). A new policy
 *  condition added here is honoured by both call sites, so the gate cannot
 *  drift between them. */
export function canPostEdit(state: WebviewState): boolean {
  return state.sendFailure === null;
}

export function reducer(state: WebviewState, action: Action): WebviewState {
  switch (action.type) {
    case "document": {
      // Two-comparison rule: the webview accepts a Document iff
      // incoming >= displayed. The host uses === on Edit base versions;
      // the two comparisons answer different questions and stay inlined
      // at their call sites. An identity-transition adoption (S3b) bypasses
      // this: a new host generation restarts docVersion lower, and version
      // ordering only holds within one generation (see the `adopt` JSDoc).
      if (!action.adopt && action.docVersion < state.docVersion) {
        return state;
      }
      return {
        ready: true,
        docVersion: action.docVersion,
        theme: action.themeKind,
        canWrite: action.canWrite,
        editInFlight: state.editInFlight && action.editPending === true,
        // A fresh non-stale Document clears a prior send failure so the user
        // can resume editing (existing behavior; kept after the warning-
        // field pruning).
        sendFailure: null,
        canStore: state.canStore,
        hostLost: state.hostLost,
      };
    }
    case "theme": {
      const next = action.themeKind;
      if (state.theme === next) {
        return state;
      }
      return { ...state, theme: next };
    }
    case "post-edit": {
      // Single-flight + save-policy gate: capability (mechanism) first,
      // then in-flight (mechanism), then the shared save-policy arm. The
      // policy arm is hoisted to canPostEdit() so edit-sync's canPost
      // consults the SAME predicate and the two cannot drift. The two
      // mechanism arms stay inline (NOT in canPostEdit) so edit-sync's
      // readonly hard-drop / single-flight semantics keep their own
      // authority — see the canPostEdit contract. (C8 removed the
      // parse/serialize warning-consent arms — sendFailure is the only
      // surviving policy condition.)
      if (!state.canWrite) {
        return state;
      }
      if (state.editInFlight) {
        return state;
      }
      if (!canPostEdit(state)) {
        return state;
      }
      return { ...state, editInFlight: true };
    }
    case "send-failure": {
      // editInFlight is untouched: post-edit is dispatched only after a
      // successful send, so a failed post never raised it — and an earlier
      // Edit that did go out is still awaiting its ack.
      return { ...state, sendFailure: action.message };
    }
    case "can-store": {
      return action.canStore === state.canStore ? state : { ...state, canStore: action.canStore };
    }
    case "host-lost": {
      return action.hostLost === state.hostLost ? state : { ...state, hostLost: action.hostLost };
    }
    case "local-edit-attempt": {
      if (state.sendFailure === null) {
        return state;
      }
      return { ...state, sendFailure: null };
    }
    default: {
      // Exhaustiveness guard — a new Action variant added without a case here
      // makes this assignment fail to compile (`action` is not `never`). The
      // arm is unreachable at runtime: `Action` is a closed internal union and
      // every dispatch site is typed. If a refactor ever violates that, THROW
      // (do not `return`) — this is the same failure mode shell.ts's HostToWebview
      // guard and every host-side closed-union switch use (quoll-editor-panel,
      // effect-executor, host-session-core all `throw "[quoll] unhandled …"`),
      // so the pair fails loud identically. The old `return _exhaustive` was the
      // lone outlier and, worse, returned the unknown ACTION object as the new
      // state (corrupting it); failing loud on an impossible state is safer and
      // consistent. shell.ts's dispatch already treats a reducer throw as a
      // precondition break it must NOT swallow.
      const _exhaustive: never = action;
      throw new Error(`[quoll] unhandled Action: ${(_exhaustive as { type: string }).type}`);
    }
  }
}
