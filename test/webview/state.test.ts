import { describe, expect, it } from "vitest";

import type { ThemeKind } from "../../src/shared/protocol.js";
import {
  type Action,
  canPostEdit,
  initialState,
  reducer,
  type WebviewState,
} from "../../src/webview/state.js";

// The reducer is the spec for webview UI/protocol state. Content lives only
// in CodeMirror's EditorState; the reducer must never carry it. Every test
// here also pins reducer purity — same (state, action) always returns the
// same next state, no clock / random / global reads.

const docAction = (
  overrides: Partial<{
    docVersion: number;
    canWrite: boolean;
    themeKind: ThemeKind;
  }> = {}
) =>
  ({
    type: "document",
    docVersion: 1,
    canWrite: true,
    themeKind: "dark",
    ...overrides,
  }) as const;

const sendFailure = "Could not send edit to host: transport failed";

// Type-level equality check (same helper, same name as
// test/extension/types-equality.test.ts). `Readonly<T>` is a homomorphic mapped
// type, so `AssertEqual<T, Readonly<T>>` is `true` only when every field of T is
// ALREADY readonly (adding `readonly` to an already-readonly field is a no-op;
// adding it to a mutable one changes the type, so the two sides diverge and this
// resolves to `false`). Distributes over union types (e.g. `Action`) because
// homomorphic mapped types distribute when applied to a union.
type AssertEqual<X, Y> =
  (<T>() => T extends X ? 1 : 2) extends <T>() => T extends Y ? 1 : 2 ? true : false;

describe("reducer — content not in state", () => {
  it("WebviewState type does not expose a `content` field at the boundary", () => {
    // Compile-time + runtime check: enumerate keys and assert `content` is
    // absent. CodeMirror's EditorState is the single source of truth for
    // document content.
    const seen = reducer(initialState, docAction({ docVersion: 5 }));
    expect(Object.keys(seen)).not.toContain("content");
    expect(Object.keys(initialState)).not.toContain("content");
  });
});

describe("reducer — exhaustiveness guard", () => {
  it("throws on an unknown action type (fail loud, not silent return)", () => {
    // The default arm is unreachable by type — `Action` is a closed union —
    // so we cast past the type system to exercise the runtime guard. It must
    // THROW (shared failure mode with shell.ts's HostToWebview guard), not
    // silently return the current state or the unknown action object.
    const unknown = { type: "no-such-action" } as unknown as Action;
    expect(() => reducer(initialState, unknown)).toThrow(/unhandled Action: no-such-action/);
  });
});

describe("reducer — ready transitions on Document arrival", () => {
  it("initial state is not ready", () => {
    expect(initialState.ready).toBe(false);
  });

  it("first non-stale Document sets ready=true", () => {
    const next = reducer(initialState, docAction({ docVersion: 1 }));
    expect(next.ready).toBe(true);
    expect(next.docVersion).toBe(1);
  });

  it("ready stays true across subsequent Documents", () => {
    const a = reducer(initialState, docAction({ docVersion: 1 }));
    const b = reducer(a, docAction({ docVersion: 2 }));
    expect(b.ready).toBe(true);
  });
});

describe("reducer — docVersion comparison rule (>= displayed)", () => {
  // The two-comparison rule: the webview accepts a Document iff
  // incoming.docVersion >= displayed. The comparison is inlined here on
  // purpose — there is no `isLaterVersion` helper.

  it("accepts strictly newer Document and advances docVersion", () => {
    const a = reducer(initialState, docAction({ docVersion: 3 }));
    const b = reducer(a, docAction({ docVersion: 7 }));
    expect(b.docVersion).toBe(7);
  });

  it("accepts equal-version Document (>= rule)", () => {
    const a = reducer(initialState, docAction({ docVersion: 4 }));
    const b = reducer(a, docAction({ docVersion: 4, canWrite: false }));
    expect(b.docVersion).toBe(4);
    expect(b.canWrite).toBe(false);
  });

  it("drops strictly older Document and returns the same state reference", () => {
    const a = reducer(initialState, docAction({ docVersion: 9 }));
    const b = reducer(a, docAction({ docVersion: 5, canWrite: false }));
    expect(b).toBe(a);
    expect(b.docVersion).toBe(9);
    expect(b.canWrite).toBe(true);
  });
});

describe("reducer — canWrite follows latest non-stale Document", () => {
  it("flips from true to false on a fresh Document", () => {
    const a = reducer(initialState, docAction({ docVersion: 1, canWrite: true }));
    const b = reducer(a, docAction({ docVersion: 2, canWrite: false }));
    expect(b.canWrite).toBe(false);
  });

  it("stale Document does not affect canWrite", () => {
    const a = reducer(initialState, docAction({ docVersion: 4, canWrite: true }));
    const b = reducer(a, docAction({ docVersion: 1, canWrite: false }));
    expect(b.canWrite).toBe(true);
  });
});

describe("reducer — editInFlight single-flight invariant", () => {
  it("post-edit advances editInFlight when guards pass", () => {
    const a = reducer(initialState, docAction({ docVersion: 1 }));
    const b = reducer(a, { type: "post-edit" });
    expect(b.editInFlight).toBe(true);
  });

  it("second post-edit while one is in flight is a no-op", () => {
    const a = reducer(initialState, docAction({ docVersion: 1 }));
    const b = reducer(a, { type: "post-edit" });
    const c = reducer(b, { type: "post-edit" });
    expect(c).toBe(b);
  });

  it("non-stale Document clears editInFlight", () => {
    const a = reducer(initialState, docAction({ docVersion: 1 }));
    const b = reducer(a, { type: "post-edit" });
    expect(b.editInFlight).toBe(true);
    const c = reducer(b, docAction({ docVersion: 2 }));
    expect(c.editInFlight).toBe(false);
  });

  it("a Document produced before the host judged the Edit keeps editInFlight", () => {
    const a = reducer(initialState, docAction({ docVersion: 1 }));
    const b = reducer(a, { type: "post-edit" });
    const pending = reducer(b, { ...docAction({ docVersion: 1 }), editPending: true });
    expect(pending.editInFlight).toBe(true);
    // Absent and `false` both mean "judged": the flag clears.
    expect(reducer(pending, docAction({ docVersion: 1 })).editInFlight).toBe(false);
    const judged = reducer(pending, { ...docAction({ docVersion: 1 }), editPending: false });
    expect(judged.editInFlight).toBe(false);
  });

  it("editPending never RAISES editInFlight", () => {
    const a = reducer(initialState, docAction({ docVersion: 1 }));
    const b = reducer(a, { ...docAction({ docVersion: 2 }), editPending: true });
    expect(b.editInFlight).toBe(false);
  });

  it("stale Document does NOT clear editInFlight", () => {
    const a = reducer(initialState, docAction({ docVersion: 5 }));
    const b = reducer(a, { type: "post-edit" });
    const c = reducer(b, docAction({ docVersion: 2 }));
    expect(c.editInFlight).toBe(true);
  });

  // Design debt acknowledged: pinning the reducer's same-`docVersion`
  // Document = "clear editInFlight" behaviour overloads the same code path
  // for two intents (post-applyEdit ack and visible-transition resync).
  // Acceptable because the host now silently drops inbound Edits during the
  // write lock (QuollEditorPanel inbound-Edit silent-drop arm) so no third
  // source of same-`docVersion` Documents can race. The cleaner long-term
  // fix is a dedicated `ack` message in a future protocol revision; deferred
  // because it requires coordinated reducer + protocol changes.
  it("same-docVersion Document re-applies state (visible-transition reset)", () => {
    // The host posts a Document on onDidChangeViewState (visible edge) AND
    // on onDidChangeTextDocument. A hidden→visible transition immediately
    // after an external edit can dispatch two Documents with the same
    // docVersion back to back. The reducer treats the second one as a
    // fresh apply (editInFlight: false). This is the *intended*
    // visible-transition reset — pin it so a future "early-return on equal
    // docVersion" refactor cannot silently change behaviour.
    const seeded = reducer(initialState, docAction({ docVersion: 3 }));
    expect(seeded.editInFlight).toBe(false);
    expect(seeded.ready).toBe(true);
    expect(seeded.docVersion).toBe(3);

    const afterPostEdit = reducer(seeded, { type: "post-edit" });
    expect(afterPostEdit.editInFlight).toBe(true);

    // Same-docVersion Document arrives (e.g. visibility resync). The
    // reducer overwrites in place — it does NOT short-circuit to the
    // previous state — clearing editInFlight and resetting sendFailure
    // from the action payload.
    const afterResync = reducer(afterPostEdit, {
      type: "document",
      docVersion: 3,
      canWrite: true,
      themeKind: "dark",
    });
    expect(afterResync.editInFlight).toBe(false);
    expect(afterResync.docVersion).toBe(3);
    expect(afterResync.ready).toBe(true);
    expect(afterResync.sendFailure).toBeNull();
  });

  it("post-edit is dropped when canWrite is false", () => {
    const a = reducer(initialState, docAction({ docVersion: 1, canWrite: false }));
    const b = reducer(a, { type: "post-edit" });
    expect(b.editInFlight).toBe(false);
    expect(b).toBe(a);
  });
});

describe("reducer — theme updates do not touch docVersion", () => {
  it("theme action preserves docVersion", () => {
    const a = reducer(initialState, docAction({ docVersion: 9, themeKind: "dark" }));
    const b = reducer(a, { type: "theme", themeKind: "light" });
    expect(b.theme).toBe("light");
    expect(b.docVersion).toBe(9);
  });

  it("theme action preserves editInFlight", () => {
    const a = reducer(initialState, docAction({ docVersion: 1 }));
    const b = reducer(a, { type: "post-edit" });
    const c = reducer(b, { type: "theme", themeKind: "light" });
    expect(c.editInFlight).toBe(true);
    expect(c.theme).toBe("light");
  });

  it("theme action with same theme returns the same state reference", () => {
    const a = reducer(initialState, docAction({ docVersion: 1, themeKind: "dark" }));
    expect(a.theme).toBe("dark");
    const b = reducer(a, { type: "theme", themeKind: "dark" });
    expect(b).toBe(a);
  });

  it("carries an HC kind through to state.theme (host distinguishes HC from Light)", () => {
    const viaDoc = reducer(initialState, docAction({ docVersion: 1, themeKind: "hc-dark" }));
    expect(viaDoc.theme).toBe("hc-dark");
    const viaTheme = reducer(viaDoc, { type: "theme", themeKind: "hc-light" });
    expect(viaTheme.theme).toBe("hc-light");
  });
});

describe("reducer — save policy: send-failure arm", () => {
  // A local send failure prevents Edit posting and surfaces the error.
  // The next local edit clears the send gate so the latest bytes can retry.

  it("send-failure surfaces the error and preserves an outstanding Edit", () => {
    const a = reducer(initialState, docAction({ docVersion: 1 }));
    const b = reducer(a, { type: "post-edit" });
    const c = reducer(b, { type: "send-failure", message: sendFailure });
    expect(c.sendFailure).toEqual(sendFailure);
    expect(c.editInFlight).toBe(true);
  });

  it("send-failure leaves an idle editor idle", () => {
    const state = reducer(initialState, docAction());
    expect(reducer(state, { type: "send-failure", message: sendFailure })).toEqual({
      ...state,
      sendFailure,
    });
  });

  it("post-edit is dropped while a send-failure is unresolved", () => {
    const a = reducer(initialState, docAction({ docVersion: 1 }));
    const b = reducer(a, { type: "send-failure", message: sendFailure });
    const c = reducer(b, { type: "post-edit" });
    expect(c.editInFlight).toBe(false);
    expect(c).toBe(b);
  });

  it("non-stale Document clears a prior send-failure", () => {
    const a = reducer(initialState, docAction({ docVersion: 1 }));
    const b = reducer(a, { type: "send-failure", message: sendFailure });
    const c = reducer(b, docAction({ docVersion: 2 }));
    expect(c.sendFailure).toBeNull();
  });
});

describe("canPostEdit — save-policy gate is the single source of truth", () => {
  // canPostEdit is the POLICY layer the reducer's post-edit case AND
  // edit-sync's canPost (via editor.ts) both consult, so the gate cannot
  // drift between them. These tests pin the contract that it encodes the
  // policy condition (sendFailure) and DELIBERATELY excludes the two
  // mechanism gates (canWrite, editInFlight) — edit-sync enforces those
  // itself, and folding them in would make its readonly hard-drop
  // ambiguous. (C8 retired the parse/serialize warning-consent states, so
  // sendFailure is the only surviving policy condition.)

  const stateWith = (overrides: Partial<WebviewState>): WebviewState => ({
    ...initialState,
    ready: true,
    canWrite: true,
    ...overrides,
  });

  it("permits posting when no send-failure is pending", () => {
    expect(canPostEdit(stateWith({}))).toBe(true);
  });

  it("blocks posting while a send-failure is unresolved", () => {
    expect(canPostEdit(stateWith({ sendFailure }))).toBe(false);
  });

  it("ignores capability — readonly is a MECHANISM gate, not policy", () => {
    // canWrite=false must NOT make canPostEdit return false: edit-sync's
    // readOnly Compartment HARD-DROPS readonly changes before canPost is
    // consulted. If this predicate also gated on canWrite, a readonly
    // state would route through canPost's soft-buffer arm instead of the
    // drop — the exact ambiguity the contract forbids.
    expect(canPostEdit(stateWith({ canWrite: false }))).toBe(true);
  });

  it("ignores in-flight — single-flight is a MECHANISM gate, not policy", () => {
    // editInFlight is edit-sync's own single-flight tracker; canPostEdit
    // must not duplicate it.
    expect(canPostEdit(stateWith({ editInFlight: true }))).toBe(true);
  });

  it("agrees with the reducer's post-edit policy arm", () => {
    // The reducer drops a post-edit when canPostEdit is false (with
    // capability + in-flight clear). Pin that the two stay in lockstep.
    const seeded = reducer(initialState, docAction({ docVersion: 1 }));
    const withError = reducer(seeded, { type: "send-failure", message: sendFailure });
    expect(canPostEdit(withError)).toBe(false);
    const blocked = reducer(withError, { type: "post-edit" });
    expect(blocked).toBe(withError); // dropped — no editInFlight

    const cleared = reducer(withError, { type: "local-edit-attempt" });
    expect(canPostEdit(cleared)).toBe(true);
    const posted = reducer(cleared, { type: "post-edit" });
    expect(posted.editInFlight).toBe(true);
  });
});

describe("reducer — local-edit-attempt clears sendFailure for retry", () => {
  // After a local send fails, sendFailure
  // is non-null and the post-edit gate is closed. The user typing another
  // character is their intent to retry — the next local-edit-attempt
  // clears sendFailure so the debounced flush can ship a fresh Edit.

  it("clears a prior send-failure", () => {
    const a = reducer(initialState, docAction({ docVersion: 1 }));
    const withError = reducer(a, { type: "send-failure", message: sendFailure });
    expect(withError.sendFailure).toEqual(sendFailure);
    const cleared = reducer(withError, { type: "local-edit-attempt" });
    expect(cleared.sendFailure).toBeNull();
  });

  it("does not touch editInFlight", () => {
    // An idle send failure and its retry leave the flight flag idle.
    const a = reducer(initialState, docAction({ docVersion: 1 }));
    const withError = reducer(a, { type: "send-failure", message: sendFailure });
    const cleared = reducer(withError, { type: "local-edit-attempt" });
    expect(cleared.editInFlight).toBe(false);
  });

  it("post-edit unblocks after local-edit-attempt clears the error", () => {
    const a = reducer(initialState, docAction({ docVersion: 1 }));
    const withError = reducer(a, { type: "send-failure", message: sendFailure });
    const cleared = reducer(withError, { type: "local-edit-attempt" });
    const posted = reducer(cleared, { type: "post-edit" });
    expect(posted.editInFlight).toBe(true);
  });

  it("is a no-op when sendFailure is already null (returns same reference)", () => {
    // Avoid unnecessary re-renders: every keystroke must not spend a render
    // tick on a dispatch that has no effect. The shell relies on
    // referential identity to short-circuit dispatch / onReducerCommit.
    const seeded = reducer(initialState, docAction({ docVersion: 1 }));
    const result = reducer(seeded, { type: "local-edit-attempt" });
    expect(result).toBe(seeded);
  });
});

describe("reducer — purity", () => {
  // The reducer must be referentially transparent: same (state, action)
  // always returns the same next state. No reads from localStorage,
  // Date.now(), or acquireVsCodeApi() inside the reducer.

  it("returns deep-equal output for the same input on repeated calls", () => {
    const action = docAction({ docVersion: 3 });
    const a = reducer(initialState, action);
    const b = reducer(initialState, action);
    expect(b).toEqual(a);
  });

  it("does not mutate the input state object", () => {
    const snapshot = { ...initialState };
    reducer(initialState, docAction({ docVersion: 1 }));
    expect(initialState).toEqual(snapshot);
  });

  it("returned state matches the WebviewState shape", () => {
    const a = reducer(initialState, docAction({ docVersion: 1 }));
    // Pin the property set so additions / removals show up as test diffs.
    expect(Object.keys(a).sort()).toEqual(
      [
        "canStore",
        "canWrite",
        "docVersion",
        "editInFlight",
        "hostLost",
        "ready",
        "sendFailure",
        "theme",
      ].sort()
    );
  });

  it("WebviewState is assignable from initialState", () => {
    const s: typeof initialState = initialState;
    expect(s).toBe(initialState);
  });

  it("initialState is frozen, so a stray write cannot poison later mounts", () => {
    // `initialState` is a module-level singleton every shell aliases at mount
    // (shell.ts `let state: WebviewState = initialState`). Both halves of the
    // guard are pinned here: the `@ts-expect-error` fails the BUILD if the
    // `readonly` modifiers are dropped (the directive becomes unused), and the
    // throw fails this TEST if the `Object.freeze` is dropped.
    expect(Object.isFrozen(initialState)).toBe(true);
    expect(() => {
      // @ts-expect-error — WebviewState fields are readonly by design.
      initialState.ready = true;
    }).toThrow(TypeError);
    expect(initialState.ready).toBe(false);
  });
});

describe("reducer — readonly compile-time pin", () => {
  it("every WebviewState and Action field is readonly at compile time", () => {
    // Type-level pin (compile-time, not runtime): unlike the single-field
    // `@ts-expect-error` above, this covers ALL fields of WebviewState and
    // ALL variants/fields of Action in one place, and automatically covers
    // any field added later — no per-field update needed when the shape
    // grows. If any field (existing or future) loses its `readonly`
    // modifier, `AssertEqual<>` resolves to `false` and assigning it to a
    // `true`-typed const fails `pnpm compile` / `tsc -p test/webview`.
    const stateAllReadonly: AssertEqual<WebviewState, Readonly<WebviewState>> = true;
    const actionAllReadonly: AssertEqual<Action, Readonly<Action>> = true;
    expect(stateAllReadonly && actionAllReadonly).toBe(true);
  });
});

describe("reducer — can-store", () => {
  it("starts true, follows the action and outlives a Document", () => {
    expect(initialState.canStore).toBe(true);
    const off = reducer(initialState, { type: "can-store", canStore: false });
    expect(off.canStore).toBe(false);
    expect(reducer(off, { type: "can-store", canStore: false })).toBe(off);
    const seeded = reducer(off, {
      type: "document",
      docVersion: 1,
      canWrite: true,
      themeKind: "light",
    });
    expect(seeded.canStore).toBe(false);
  });
});

describe("reducer — host-lost", () => {
  it("starts false, follows the action and changes nothing else", () => {
    expect(initialState.hostLost).toBe(false);
    const lost = reducer(initialState, { type: "host-lost", hostLost: true });
    expect(lost).toEqual({ ...initialState, hostLost: true });
    expect(reducer(lost, { type: "host-lost", hostLost: true })).toBe(lost);
    expect(reducer(lost, { type: "host-lost", hostLost: false })).toEqual(initialState);
  });
});
