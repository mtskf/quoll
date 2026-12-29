import { describe, expect, it } from "vitest";

import {
  buildAliveMessage,
  buildCanStoreMessage,
  buildFormatCommandMessage,
  buildFormatDocumentMessage,
  buildKeptTextDoneMessage,
  buildKeptTextMessage,
  buildPastePlainMessage,
  buildSaveFlushDoneMessage,
  buildSaveFlushMessage,
  buildSwitchAbortedMessage,
  buildSwitchCommandMessage,
  buildSwitchToTextMessage,
  buildViewStateRestoreMessage,
  FORMAT_ACTIONS,
  isHostToWebview,
  isViewStateWire,
  isWebviewToHost,
  MAX_CONTENT_LENGTH,
  MAX_DIRECTORY_ENTRIES,
  MAX_HREF_LENGTH,
  MAX_IMAGE_DATA_LENGTH,
  MAX_KEPT_LENGTH,
  MAX_LINE_NUMBER,
  MAX_LINT_CODE_LENGTH,
  MAX_LINT_COORDINATE,
  MAX_LINT_DIAGNOSTICS,
  MAX_LINT_MESSAGE_LENGTH,
  MAX_REQUEST_ID_LENGTH,
  MAX_VIEW_STATE_FOLDS,
  PROTOCOL_VERSION,
  type ViewStateWire,
} from "../../src/shared/protocol.js";

// These tests are the security boundary for every payload crossing the
// extension-host ⇄ webview seam. Any future protocol edit must keep them
// green — that is the contract.

// ---------- helpers ----------

const validDocument = () =>
  ({
    protocol: PROTOCOL_VERSION,
    type: "document",
    content: "hello",
    docVersion: 0,
    themeKind: "light",
    canWrite: true,
    eol: "\n",
    externalEpoch: 0,
    epochGeneration: 1,
    settledEditId: 0,
  }) as const;

const validTheme = () =>
  ({
    protocol: PROTOCOL_VERSION,
    type: "theme",
    themeKind: "dark",
  }) as const;

const validReady = () =>
  ({
    protocol: PROTOCOL_VERSION,
    type: "ready",
  }) as const;

const validEdit = () =>
  ({
    protocol: PROTOCOL_VERSION,
    type: "edit",
    content: "edited",
    baseDocVersion: 1,
    editId: 1,
  }) as const;

// String of exactly `len` UTF-16 code units (matches the validator's
// String.prototype.length semantics).
const stringOfLength = (len: number): string => "a".repeat(len);

describe("directory completion messages", () => {
  const requestId = stringOfLength(MAX_REQUEST_ID_LENGTH);
  const request = { protocol: PROTOCOL_VERSION, type: "list-directory", requestId, dir: "" };
  const listing = { protocol: PROTOCOL_VERSION, type: "directory-listing", requestId, entries: [] };

  it("accepts empty and maximum-length directory requests", () => {
    expect(isWebviewToHost(request)).toBe(true);
    expect(isWebviewToHost({ ...request, dir: stringOfLength(MAX_HREF_LENGTH) })).toBe(true);
  });

  it.each([
    { requestId: undefined },
    { requestId: `${requestId}a` },
    { dir: 1 },
    { dir: stringOfLength(MAX_HREF_LENGTH + 1) },
  ])("rejects malformed directory requests", (override) => {
    expect(isWebviewToHost({ ...request, ...override })).toBe(false);
  });

  it("accepts empty and maximum-count directory replies", () => {
    const entries = Array.from({ length: MAX_DIRECTORY_ENTRIES }, (_, index) => ({
      name: index === 0 ? stringOfLength(MAX_HREF_LENGTH) : String(index),
      kind: index % 2 ? "file" : "directory",
    }));
    expect(isHostToWebview(listing)).toBe(true);
    expect(isHostToWebview({ ...listing, entries })).toBe(true);
    expect(isHostToWebview({ ...listing, entries: [...entries, entries[0]] })).toBe(false);
  });

  it("accepts null for a failed directory reply", () => {
    expect(isHostToWebview({ ...listing, entries: null })).toBe(true);
  });

  it.each([
    { requestId: undefined },
    { requestId: `${requestId}a` },
    { entries: undefined },
    { entries: {} },
    { entries: Array(1) },
    { entries: [null] },
    { entries: [{ name: "a", kind: "symlink" }] },
    { entries: [{ name: "", kind: "file" }] },
    { entries: [{ name: stringOfLength(MAX_HREF_LENGTH + 1), kind: "file" }] },
  ])("rejects malformed directory replies", (override) => {
    expect(isHostToWebview({ ...listing, ...override })).toBe(false);
  });
});

// ---------- envelope-level rejections (shared by both directions) ----------

describe("envelope rejections (both directions)", () => {
  // Labelled rather than raw — `it.each` with `%p` formatting cannot stringify
  // a Symbol, and the label is clearer in test output anyway.
  const nonObjects: Array<[string, unknown]> = [
    ["undefined", undefined],
    ["null", null],
    ["number 0", 0],
    ["number 1", 1],
    ["string", "document"],
    ["true", true],
    ["false", false],
    ["symbol", Symbol("x")],
    ["empty array", []],
    ["array of valid envelope", [{ protocol: PROTOCOL_VERSION, type: "document" }]],
  ];

  it.each(nonObjects)("isHostToWebview rejects %s", (_label, value) => {
    expect(isHostToWebview(value)).toBe(false);
  });

  it.each(nonObjects)("isWebviewToHost rejects %s", (_label, value) => {
    expect(isWebviewToHost(value)).toBe(false);
  });

  it("isHostToWebview rejects missing protocol field", () => {
    const { protocol: _omit, ...rest } = validDocument();
    expect(isHostToWebview(rest)).toBe(false);
  });

  it("isWebviewToHost rejects missing protocol field", () => {
    const { protocol: _omit, ...rest } = validEdit();
    expect(isWebviewToHost(rest)).toBe(false);
  });

  // Wrong protocol versions: anything other than the exact numeric constant
  // must be rejected. Strict equality means String(PROTOCOL_VERSION) (string)
  // is not PROTOCOL_VERSION (number) — derived from the constant so a future
  // version bump can't quietly vacuate this case.
  const wrongProtocols: Array<unknown> = [
    0,
    PROTOCOL_VERSION + 1,
    PROTOCOL_VERSION - 0.5,
    String(PROTOCOL_VERSION),
    null,
    undefined,
    true,
    {},
  ];

  it.each(wrongProtocols)("isHostToWebview rejects wrong protocol value %p", (protocol) => {
    expect(isHostToWebview({ ...validDocument(), protocol })).toBe(false);
    expect(isHostToWebview({ ...validTheme(), protocol })).toBe(false);
  });

  it.each(wrongProtocols)("isWebviewToHost rejects wrong protocol value %p", (protocol) => {
    expect(isWebviewToHost({ ...validEdit(), protocol })).toBe(false);
    expect(isWebviewToHost({ ...validReady(), protocol })).toBe(false);
  });

  it("isHostToWebview rejects missing type field", () => {
    expect(isHostToWebview({ protocol: PROTOCOL_VERSION })).toBe(false);
  });

  it("isWebviewToHost rejects missing type field", () => {
    expect(isWebviewToHost({ protocol: PROTOCOL_VERSION })).toBe(false);
  });

  const unknownTypes: Array<unknown> = [
    "init",
    "revive",
    "update",
    "Document",
    "DOCUMENT",
    "",
    null,
    undefined,
    0,
    1,
    {},
  ];

  it.each(unknownTypes)("isHostToWebview rejects unknown type %p", (type) => {
    expect(isHostToWebview({ protocol: PROTOCOL_VERSION, type })).toBe(false);
  });

  it.each(unknownTypes)("isWebviewToHost rejects unknown type %p", (type) => {
    expect(isWebviewToHost({ protocol: PROTOCOL_VERSION, type })).toBe(false);
  });
});

// ---------- isHostToWebview / document ----------

describe("isHostToWebview — document", () => {
  it("document requires a non-negative safe-integer settledEditId", () => {
    expect(isHostToWebview({ ...validDocument(), settledEditId: 0 })).toBe(true);
    expect(isHostToWebview({ ...validDocument(), settledEditId: 7 })).toBe(true);
    for (const settledEditId of [undefined, -1, 1.5, "0"]) {
      expect(isHostToWebview({ ...validDocument(), settledEditId })).toBe(false);
    }
  });

  it("accepts a fully valid document", () => {
    expect(isHostToWebview(validDocument())).toBe(true);
  });

  it("accepts a fully valid document with no reason field", () => {
    expect(isHostToWebview(validDocument())).toBe(true);
  });

  it("validator is pass-through on reason: accepts documents that carry one", () => {
    // The validator never branches on `reason`; an inbound document with a
    // legacy reason payload is accepted unchanged (and the webview never
    // reads it). Pinning the new host emitter side is done in
    // test/extension/session/document-message.test.ts via Object.keys(...).sort().
    for (const reason of ["init", "revive", "external", "accepted", "anything"]) {
      expect(isHostToWebview({ ...validDocument(), reason })).toBe(true);
    }
  });

  it("validator is structurally pass-through on document: accepts arbitrary unknown extra fields", () => {
    // The validator is structural: extra unknown keys do not invalidate a
    // structurally correct envelope (additive forward-compat). A future
    // tightening is a deliberate decision, not a silent regression.
    expect(isHostToWebview({ ...validDocument(), metadata: { cursor: 42 } })).toBe(true);
    expect(
      isHostToWebview({ ...validDocument(), customField: "anything", anotherField: 123 })
    ).toBe(true);
  });

  it("rejects missing content", () => {
    const { content: _omit, ...rest } = validDocument();
    expect(isHostToWebview(rest)).toBe(false);
  });

  const nonStrings: Array<unknown> = [undefined, null, 0, 1, true, {}, [], Buffer.from("hi")];

  it.each(nonStrings)("rejects non-string content %p", (content) => {
    expect(isHostToWebview({ ...validDocument(), content })).toBe(false);
  });

  it("accepts empty string content", () => {
    expect(isHostToWebview({ ...validDocument(), content: "" })).toBe(true);
  });

  it("accepts content exactly at MAX_CONTENT_LENGTH", () => {
    const content = stringOfLength(MAX_CONTENT_LENGTH);
    expect(content.length).toBe(MAX_CONTENT_LENGTH);
    expect(isHostToWebview({ ...validDocument(), content })).toBe(true);
  });

  // Directional cap: MAX_CONTENT_LENGTH bounds webview→host edits only. The
  // host owns the canonical TextDocument and is not the abuse vector, so
  // host→webview Document.content is uncapped (any length is accepted, as
  // long as it is a string). Asserting the boundary explicitly here so that
  // a future regression (reintroducing a host-side cap) fails CI loudly.
  it("accepts content at MAX_CONTENT_LENGTH + 1 (host→webview is uncapped)", () => {
    const content = stringOfLength(MAX_CONTENT_LENGTH + 1);
    expect(content.length).toBe(MAX_CONTENT_LENGTH + 1);
    expect(isHostToWebview({ ...validDocument(), content })).toBe(true);
  });

  it("accepts content well beyond MAX_CONTENT_LENGTH (host→webview is uncapped)", () => {
    const content = stringOfLength(MAX_CONTENT_LENGTH * 2);
    expect(isHostToWebview({ ...validDocument(), content })).toBe(true);
  });

  it("rejects missing docVersion", () => {
    const { docVersion: _omit, ...rest } = validDocument();
    expect(isHostToWebview(rest)).toBe(false);
  });

  it("accepts docVersion === 0", () => {
    expect(isHostToWebview({ ...validDocument(), docVersion: 0 })).toBe(true);
  });

  it("accepts docVersion at Number.MAX_SAFE_INTEGER", () => {
    expect(
      isHostToWebview({
        ...validDocument(),
        docVersion: Number.MAX_SAFE_INTEGER,
      })
    ).toBe(true);
  });

  const badDocVersions: Array<unknown> = [
    -1,
    -0.5,
    0.5,
    1.0001,
    Number.MAX_SAFE_INTEGER + 1,
    Number.MAX_SAFE_INTEGER + 2,
    Number.MAX_VALUE,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    Number.NaN,
    "0",
    "1",
    null,
    undefined,
    true,
    false,
    {},
  ];

  it.each(badDocVersions)("rejects invalid docVersion %p", (docVersion) => {
    expect(isHostToWebview({ ...validDocument(), docVersion })).toBe(false);
  });

  const nonBooleans: Array<unknown> = [undefined, null, 0, 1, "true", "false", "", {}, []];

  // "hc" is NOT a valid value — the enum is hc-dark / hc-light (both HC kinds
  // are carried distinctly on the wire; the webview collapses them for display).
  const badThemeKinds: Array<unknown> = ["hc", "", "DARK", "Light", 1, true, null, {}, []];

  it.each(badThemeKinds)("rejects invalid themeKind %p", (themeKind) => {
    expect(isHostToWebview({ ...validDocument(), themeKind })).toBe(false);
  });

  it.each(["dark", "light", "hc-dark", "hc-light"])("accepts themeKind %p", (themeKind) => {
    expect(isHostToWebview({ ...validDocument(), themeKind })).toBe(true);
  });

  it.each(nonBooleans)("rejects non-boolean canWrite %p", (canWrite) => {
    expect(isHostToWebview({ ...validDocument(), canWrite })).toBe(false);
  });

  it("rejects missing themeKind", () => {
    const { themeKind: _omit, ...rest } = validDocument();
    expect(isHostToWebview(rest)).toBe(false);
  });

  it("rejects missing canWrite", () => {
    const { canWrite: _omit, ...rest } = validDocument();
    expect(isHostToWebview(rest)).toBe(false);
  });

  // `eol` is REQUIRED (PROTOCOL_VERSION 2): the webview never infers it from
  // content, so there is no fallback for an absent value. A bare "\r" is not a
  // TextDocument EOL.
  it.each(["\n", "\r\n"])("accepts eol %j", (eol) => {
    expect(isHostToWebview({ ...validDocument(), eol })).toBe(true);
  });

  it("rejects missing eol", () => {
    const { eol: _omit, ...rest } = validDocument();
    expect(isHostToWebview(rest)).toBe(false);
  });

  it.each(["\r", "", "lf", "crlf", "\n\n", 1, 0, true, null, undefined, {}, []])(
    "rejects invalid eol %j",
    (eol) => {
      expect(isHostToWebview({ ...validDocument(), eol })).toBe(false);
    }
  );
});

// ---------- isHostToWebview / document — externalEpoch + epochGeneration (S3a) ----------

describe("isHostToWebview — document epoch identity pair (S3a)", () => {
  it("accepts a document carrying BOTH valid epoch fields", () => {
    expect(isHostToWebview({ ...validDocument(), externalEpoch: 0, epochGeneration: 12345 })).toBe(
      true
    );
    expect(isHostToWebview({ ...validDocument(), externalEpoch: 7, epochGeneration: 1 })).toBe(
      true
    );
  });

  it("rejects a document with NEITHER epoch field", () => {
    const { externalEpoch: _e, epochGeneration: _g, ...rest } = validDocument();
    expect(isHostToWebview(rest)).toBe(false);
  });

  it("rejects a document missing externalEpoch", () => {
    const { externalEpoch: _omit, ...rest } = validDocument();
    expect(isHostToWebview(rest)).toBe(false);
  });

  it("rejects a document missing epochGeneration", () => {
    const { epochGeneration: _omit, ...rest } = validDocument();
    expect(isHostToWebview(rest)).toBe(false);
  });

  const badEpochComponents: Array<[string, unknown]> = [
    ["negative", -1],
    ["fractional", 1.5],
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["beyond 2^53", Number.MAX_SAFE_INTEGER + 1],
    ["string", "1"],
    ["boolean", true],
    ["null", null],
    ["object", {}],
  ];

  it.each(badEpochComponents)("rejects invalid externalEpoch (%s)", (_label, externalEpoch) => {
    expect(isHostToWebview({ ...validDocument(), externalEpoch, epochGeneration: 1 })).toBe(false);
  });

  it.each(badEpochComponents)("rejects invalid epochGeneration (%s)", (_label, epochGeneration) => {
    expect(isHostToWebview({ ...validDocument(), externalEpoch: 0, epochGeneration })).toBe(false);
  });
});

// ---------- isHostToWebview / theme ----------

describe("isHostToWebview — theme", () => {
  it("accepts a valid theme message", () => {
    expect(isHostToWebview(validTheme())).toBe(true);
  });

  it.each(["dark", "light", "hc-dark", "hc-light"])("accepts themeKind %p", (themeKind) => {
    expect(isHostToWebview({ ...validTheme(), themeKind })).toBe(true);
  });

  const badThemeKinds: Array<unknown> = ["hc", "", "DARK", 1, true, null, {}, []];

  it.each(badThemeKinds)("rejects invalid themeKind %p", (themeKind) => {
    expect(isHostToWebview({ ...validTheme(), themeKind })).toBe(false);
  });

  it("rejects missing themeKind", () => {
    expect(isHostToWebview({ protocol: PROTOCOL_VERSION, type: "theme" })).toBe(false);
  });

  it("validator is structurally pass-through on theme: accepts arbitrary unknown extra fields", () => {
    // Same structural pass-through invariant as the document arm: extra unknown
    // keys do not invalidate a structurally correct envelope.
    expect(isHostToWebview({ ...validTheme(), reason: "theme-change" })).toBe(true);
    expect(isHostToWebview({ ...validTheme(), metadata: { foo: "bar" } })).toBe(true);
  });
});

// ---------- isWebviewToHost / ready ----------

describe("isWebviewToHost — ready", () => {
  it("accepts a valid ready message", () => {
    expect(isWebviewToHost(validReady())).toBe(true);
  });

  it("ignores extra fields on ready", () => {
    // The validator is structural: extra unknown keys do not invalidate a
    // structurally correct envelope. This documents that intent so a future
    // tightening (e.g. strict shape) is a deliberate decision, not a silent
    // regression.
    expect(isWebviewToHost({ ...validReady(), unexpected: "x" })).toBe(true);
  });
});

// ---------- isWebviewToHost / edit ----------

describe("isWebviewToHost — edit", () => {
  it("edit requires a positive safe-integer editId", () => {
    const ok = {
      protocol: PROTOCOL_VERSION,
      type: "edit",
      content: "x",
      baseDocVersion: 1,
      editId: 1,
    };
    expect(isWebviewToHost(ok)).toBe(true);
    for (const editId of [undefined, 0, -1, 1.5, "1", Number.MAX_SAFE_INTEGER + 1]) {
      expect(isWebviewToHost({ ...ok, editId })).toBe(false);
    }
  });

  it("accepts a fully valid edit", () => {
    expect(isWebviewToHost(validEdit())).toBe(true);
  });

  it("rejects missing content", () => {
    const { content: _omit, ...rest } = validEdit();
    expect(isWebviewToHost(rest)).toBe(false);
  });

  const nonStrings: Array<unknown> = [undefined, null, 0, 1, true, {}, []];

  it.each(nonStrings)("rejects non-string content %p", (content) => {
    expect(isWebviewToHost({ ...validEdit(), content })).toBe(false);
  });

  it("accepts empty string content", () => {
    expect(isWebviewToHost({ ...validEdit(), content: "" })).toBe(true);
  });

  it("accepts content exactly at MAX_CONTENT_LENGTH", () => {
    const content = stringOfLength(MAX_CONTENT_LENGTH);
    expect(content.length).toBe(MAX_CONTENT_LENGTH);
    expect(isWebviewToHost({ ...validEdit(), content })).toBe(true);
  });

  it("rejects content at MAX_CONTENT_LENGTH + 1", () => {
    const content = stringOfLength(MAX_CONTENT_LENGTH + 1);
    expect(content.length).toBe(MAX_CONTENT_LENGTH + 1);
    expect(isWebviewToHost({ ...validEdit(), content })).toBe(false);
  });

  it("rejects missing baseDocVersion", () => {
    const { baseDocVersion: _omit, ...rest } = validEdit();
    expect(isWebviewToHost(rest)).toBe(false);
  });

  it("accepts baseDocVersion === 0", () => {
    expect(isWebviewToHost({ ...validEdit(), baseDocVersion: 0 })).toBe(true);
  });

  it("accepts baseDocVersion at Number.MAX_SAFE_INTEGER", () => {
    expect(
      isWebviewToHost({
        ...validEdit(),
        baseDocVersion: Number.MAX_SAFE_INTEGER,
      })
    ).toBe(true);
  });

  const badBaseDocVersions: Array<unknown> = [
    -1,
    -0.5,
    0.5,
    1.0001,
    Number.MAX_SAFE_INTEGER + 1,
    Number.MAX_SAFE_INTEGER + 2,
    Number.MAX_VALUE,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    Number.NaN,
    "0",
    "1",
    null,
    undefined,
    true,
    false,
    {},
  ];

  it.each(badBaseDocVersions)("rejects invalid baseDocVersion %p", (baseDocVersion) => {
    expect(isWebviewToHost({ ...validEdit(), baseDocVersion })).toBe(false);
  });

  it("validator is structurally pass-through on edit: accepts arbitrary unknown extra fields", () => {
    // Same structural pass-through invariant as the host-→-webview arms:
    // extra unknown keys do not invalidate a structurally correct envelope.
    expect(isWebviewToHost({ ...validEdit(), userAgent: "Quoll/0.5" })).toBe(true);
  });
});

// ---------- isWebviewToHost / open-external ----------

const validOpenExternal = () =>
  ({
    protocol: PROTOCOL_VERSION,
    type: "open-external",
    href: "https://example.com",
  }) as const;

describe("isWebviewToHost — open-external", () => {
  it("accepts a well-formed open-external", () => {
    expect(isWebviewToHost(validOpenExternal())).toBe(true);
  });

  it("rejects when href is missing", () => {
    const { href: _omit, ...rest } = validOpenExternal();
    expect(isWebviewToHost(rest)).toBe(false);
  });

  it("rejects when href is not a string", () => {
    for (const bad of [null, undefined, 42, true, [], {}]) {
      expect(isWebviewToHost({ ...validOpenExternal(), href: bad })).toBe(false);
    }
  });

  it("accepts href exactly at MAX_HREF_LENGTH", () => {
    const href = stringOfLength(MAX_HREF_LENGTH);
    expect(href.length).toBe(MAX_HREF_LENGTH);
    expect(isWebviewToHost({ ...validOpenExternal(), href })).toBe(true);
  });

  it("rejects href at MAX_HREF_LENGTH + 1", () => {
    const href = stringOfLength(MAX_HREF_LENGTH + 1);
    expect(href.length).toBe(MAX_HREF_LENGTH + 1);
    expect(isWebviewToHost({ ...validOpenExternal(), href })).toBe(false);
  });

  it("accepts unsafe-scheme hrefs (URL allowlist is the host's responsibility, NOT the protocol's)", () => {
    // The protocol validator is a SHAPE check, not a security predicate.
    // The host handler (Task 2) re-applies isAllowedUrl before openExternal.
    // Pinning this here so a future contributor does not bake URL policy
    // into the protocol layer (which would shift the gate to an untrusted
    // boundary and complicate test layering).
    for (const href of ["javascript:alert(1)", "data:text/html,x", "//evil/x", "vbscript:m"]) {
      expect(isWebviewToHost({ ...validOpenExternal(), href })).toBe(true);
    }
  });
});

// ---------- isWebviewToHost / open-link ----------

describe("isWebviewToHost — open-link", () => {
  it("accepts a well-formed open-link message", () => {
    expect(
      isWebviewToHost({ protocol: PROTOCOL_VERSION, type: "open-link", href: "./other.md" })
    ).toBe(true);
  });

  it("rejects open-link with a non-string href", () => {
    expect(isWebviewToHost({ protocol: PROTOCOL_VERSION, type: "open-link", href: 42 })).toBe(
      false
    );
  });

  it("rejects open-link whose href exceeds MAX_HREF_LENGTH", () => {
    expect(
      isWebviewToHost({
        protocol: PROTOCOL_VERSION,
        type: "open-link",
        href: "a".repeat(MAX_HREF_LENGTH + 1),
      })
    ).toBe(false);
  });
});

// ---------- isWebviewToHost / open-code-reference ----------

describe("isWebviewToHost — open-code-reference", () => {
  it("accepts open-code-reference (with and without line/col)", () => {
    expect(
      isWebviewToHost({
        protocol: PROTOCOL_VERSION,
        type: "open-code-reference",
        path: "src/foo.ts",
        line: 42,
        col: 7,
      })
    ).toBe(true);
    expect(
      isWebviewToHost({
        protocol: PROTOCOL_VERSION,
        type: "open-code-reference",
        path: "src/foo.ts",
      })
    ).toBe(true);
  });
  it("rejects open-code-reference with oversize path, bad line, or col-without-line", () => {
    expect(
      isWebviewToHost({
        protocol: PROTOCOL_VERSION,
        type: "open-code-reference",
        path: "a".repeat(8193),
      })
    ).toBe(false);
    expect(
      isWebviewToHost({
        protocol: PROTOCOL_VERSION,
        type: "open-code-reference",
        path: "x/y",
        line: 0,
      })
    ).toBe(false);
    expect(
      isWebviewToHost({
        protocol: PROTOCOL_VERSION,
        type: "open-code-reference",
        path: "x/y",
        line: 1.5,
      })
    ).toBe(false);
    expect(
      isWebviewToHost({
        protocol: PROTOCOL_VERSION,
        type: "open-code-reference",
        path: "x/y",
        col: 7,
      })
    ).toBe(false);
  });
});

// ---------- isHostToWebview / edit-rejected ----------

describe("isHostToWebview — edit-rejected", () => {
  const validEditRejected = () => ({
    protocol: PROTOCOL_VERSION,
    type: "edit-rejected" as const,
    error: { code: "unsafe_url", message: "URL is not in the allowlist: javascript:alert(1)" },
  });

  it("rejects obsolete edit-rejected under the current envelope", () => {
    expect(isHostToWebview(validEditRejected())).toBe(false);
  });

  it("rejects missing error.code", () => {
    const m = validEditRejected();
    // @ts-expect-error - intentionally malformed
    delete m.error.code;
    expect(isHostToWebview(m)).toBe(false);
  });

  it("rejects missing error.message", () => {
    const m = validEditRejected();
    // @ts-expect-error - intentionally malformed
    delete m.error.message;
    expect(isHostToWebview(m)).toBe(false);
  });

  it("rejects non-string error.code", () => {
    expect(isHostToWebview({ ...validEditRejected(), error: { code: 1, message: "x" } })).toBe(
      false
    );
  });

  it("rejects missing error object", () => {
    const { error: _omit, ...rest } = validEditRejected();
    expect(isHostToWebview(rest)).toBe(false);
  });

  it("rejects null error", () => {
    expect(isHostToWebview({ ...validEditRejected(), error: null })).toBe(false);
  });

  it("rejects protocol mismatch", () => {
    expect(isHostToWebview({ ...validEditRejected(), protocol: 999 })).toBe(false);
  });

  it("rejects obsolete edit-rejected even with extra fields", () => {
    expect(isHostToWebview({ ...validEditRejected(), futureField: "ignored" })).toBe(false);
  });
});

// ---------- isWebviewToHost / context-handoff ----------

const validContextHandoff = () =>
  ({
    protocol: PROTOCOL_VERSION,
    type: "context-handoff",
    hasSelection: true,
    startLine: 3,
    endLine: 7,
  }) as const;

describe("isWebviewToHost: context-handoff", () => {
  it("accepts a valid multi-line handoff", () => {
    expect(isWebviewToHost(validContextHandoff())).toBe(true);
  });
  it("accepts a no-selection handoff (hasSelection false, lines still present)", () => {
    expect(isWebviewToHost({ ...validContextHandoff(), hasSelection: false })).toBe(true);
  });
  it("accepts a single-line handoff", () => {
    expect(isWebviewToHost({ ...validContextHandoff(), startLine: 4, endLine: 4 })).toBe(true);
  });
  it("rejects a non-boolean hasSelection", () => {
    expect(isWebviewToHost({ ...validContextHandoff(), hasSelection: 1 })).toBe(false);
  });
  it("rejects a zero / non-positive line number", () => {
    expect(isWebviewToHost({ ...validContextHandoff(), startLine: 0 })).toBe(false);
  });
  it("rejects a fractional line number", () => {
    expect(isWebviewToHost({ ...validContextHandoff(), endLine: 2.5 })).toBe(false);
  });
  it("rejects a line number above MAX_LINE_NUMBER", () => {
    expect(isWebviewToHost({ ...validContextHandoff(), endLine: MAX_LINE_NUMBER + 1 })).toBe(false);
  });
  it("rejects a missing line field", () => {
    const { startLine: _omit, ...rest } = validContextHandoff();
    expect(isWebviewToHost(rest)).toBe(false);
  });
});

// ---------- image-write protocol ----------

describe("image-write protocol", () => {
  const okData = "iVBORw0KGgo=";

  it("accepts a well-formed image-write (webview→host)", () => {
    expect(
      isWebviewToHost({
        protocol: PROTOCOL_VERSION,
        type: "image-write",
        requestId: "1",
        data: okData,
      })
    ).toBe(true);
  });

  it("rejects image-write with oversized data", () => {
    const tooBig = "a".repeat(MAX_IMAGE_DATA_LENGTH + 1);
    expect(
      isWebviewToHost({
        protocol: PROTOCOL_VERSION,
        type: "image-write",
        requestId: "1",
        data: tooBig,
      })
    ).toBe(false);
  });

  it("rejects image-write with a non-string requestId, oversized id, or missing data", () => {
    expect(
      isWebviewToHost({
        protocol: PROTOCOL_VERSION,
        type: "image-write",
        requestId: 1,
        data: okData,
      })
    ).toBe(false);
    expect(
      isWebviewToHost({
        protocol: PROTOCOL_VERSION,
        type: "image-write",
        requestId: "x".repeat(65),
        data: okData,
      })
    ).toBe(false);
    expect(
      isWebviewToHost({ protocol: PROTOCOL_VERSION, type: "image-write", requestId: "1" })
    ).toBe(false);
  });

  it("accepts a well-formed image-write-result (host→webview), ok and not-ok", () => {
    expect(
      isHostToWebview({
        protocol: PROTOCOL_VERSION,
        type: "image-write-result",
        requestId: "1",
        ok: true,
        relativePath: "./assets/abc.png",
      })
    ).toBe(true);
    expect(
      isHostToWebview({
        protocol: PROTOCOL_VERSION,
        type: "image-write-result",
        requestId: "1",
        ok: false,
      })
    ).toBe(true);
  });

  it("rejects image-write-result with a non-string relativePath", () => {
    expect(
      isHostToWebview({
        protocol: PROTOCOL_VERSION,
        type: "image-write-result",
        requestId: "1",
        ok: true,
        relativePath: 5,
      })
    ).toBe(false);
  });

  it("rejects an incoherent ok:true with a missing relativePath", () => {
    expect(
      isHostToWebview({
        protocol: PROTOCOL_VERSION,
        type: "image-write-result",
        requestId: "1",
        ok: true,
      })
    ).toBe(false);
  });

  it("rejects an incoherent ok:false that carries a relativePath", () => {
    expect(
      isHostToWebview({
        protocol: PROTOCOL_VERSION,
        type: "image-write-result",
        requestId: "1",
        ok: false,
        relativePath: "./assets/abc.png",
      })
    ).toBe(false);
  });
});

// ---------- isHostToWebview / editor-config ----------

describe("isHostToWebview — editor-config", () => {
  const valid = () => ({
    protocol: PROTOCOL_VERSION,
    type: "editor-config" as const,
    lintGutter: false,
    proseLint: false,
    spellcheck: true,
    fontFamily: "default" as const,
    fontSize: "default" as const,
    lineHeight: "cozy" as const,
    contentWidth: "medium" as const,
  });

  it("accepts a well-formed editor-config", () => {
    expect(isHostToWebview(valid())).toBe(true);
    expect(isHostToWebview({ ...valid(), lintGutter: true })).toBe(true);
    expect(isHostToWebview({ ...valid(), proseLint: true })).toBe(true);
    expect(isHostToWebview({ ...valid(), spellcheck: false })).toBe(true);
  });

  it("rejects a non-boolean proseLint", () => {
    expect(isHostToWebview({ ...valid(), proseLint: "yes" })).toBe(false);
    expect(isHostToWebview({ ...valid(), proseLint: 1 })).toBe(false);
  });

  it("rejects a missing proseLint", () => {
    const { proseLint: _omit, ...rest } = valid();
    expect(isHostToWebview(rest)).toBe(false);
  });

  it("rejects a non-boolean lintGutter", () => {
    expect(isHostToWebview({ ...valid(), lintGutter: "yes" })).toBe(false);
    expect(isHostToWebview({ ...valid(), lintGutter: 1 })).toBe(false);
  });

  it("rejects a missing lintGutter", () => {
    const { lintGutter: _omit, ...rest } = valid();
    expect(isHostToWebview(rest)).toBe(false);
  });

  it("rejects a non-boolean spellcheck", () => {
    expect(isHostToWebview({ ...valid(), spellcheck: "yes" })).toBe(false);
    expect(isHostToWebview({ ...valid(), spellcheck: 0 })).toBe(false);
  });

  it("rejects a missing spellcheck", () => {
    const { spellcheck: _omit, ...rest } = valid();
    expect(isHostToWebview(rest)).toBe(false);
  });

  it("rejects the wrong protocol version", () => {
    expect(isHostToWebview({ ...valid(), protocol: PROTOCOL_VERSION + 1 })).toBe(false);
  });
});

// ---------- isHostToWebview / editor-config preset fields ----------
describe("isHostToWebview — editor-config preset fields", () => {
  const valid = () => ({
    protocol: PROTOCOL_VERSION,
    type: "editor-config" as const,
    lintGutter: false,
    proseLint: false,
    spellcheck: true,
    fontFamily: "default" as const,
    fontSize: "default" as const,
    lineHeight: "cozy" as const,
    contentWidth: "medium" as const,
  });

  it("accepts a well-formed editor-config with preset fields", () => {
    expect(isHostToWebview(valid())).toBe(true);
    expect(isHostToWebview({ ...valid(), fontFamily: "serif" })).toBe(true);
    expect(isHostToWebview({ ...valid(), fontFamily: "mono" })).toBe(true);
    expect(isHostToWebview({ ...valid(), fontSize: "x-large" })).toBe(true);
    expect(isHostToWebview({ ...valid(), lineHeight: "roomy" })).toBe(true);
    expect(isHostToWebview({ ...valid(), contentWidth: "wide" })).toBe(true);
  });

  it("rejects an unknown preset id on any field", () => {
    expect(isHostToWebview({ ...valid(), fontFamily: "comic-sans" })).toBe(false);
    expect(isHostToWebview({ ...valid(), fontSize: "huge" })).toBe(false);
    expect(isHostToWebview({ ...valid(), lineHeight: "tight" })).toBe(false);
    expect(isHostToWebview({ ...valid(), contentWidth: "full" })).toBe(false);
  });

  it("rejects a missing preset field", () => {
    const { fontFamily: _omit, ...rest } = valid();
    expect(isHostToWebview(rest)).toBe(false);
  });
});

// ---------- isWebviewToHost / update-config ----------
describe("isWebviewToHost — update-config", () => {
  const valid = () => ({
    protocol: PROTOCOL_VERSION,
    type: "update-config" as const,
    key: "quoll.editor.fontFamily" as const,
    value: "serif" as const,
  });

  it("accepts a well-formed update-config for each key", () => {
    expect(isWebviewToHost(valid())).toBe(true);
    expect(isWebviewToHost({ ...valid(), key: "quoll.editor.fontSize", value: "large" })).toBe(
      true
    );
    expect(isWebviewToHost({ ...valid(), key: "quoll.editor.lineHeight", value: "compact" })).toBe(
      true
    );
    expect(isWebviewToHost({ ...valid(), key: "quoll.editor.contentWidth", value: "wide" })).toBe(
      true
    );
  });

  it("rejects an unknown key", () => {
    expect(isWebviewToHost({ ...valid(), key: "quoll.lint.gutter.enabled" })).toBe(false);
    expect(isWebviewToHost({ ...valid(), key: "arbitrary.key" })).toBe(false);
  });

  it("rejects a prototype key WITHOUT throwing (Object.hasOwn gate, not `in`)", () => {
    // `"toString" in EDITOR_PREF_VALUE_SETS` is TRUE on a plain object, which
    // would then index a Function and throw on `.has(...)`. isWebviewToHost is
    // called un-try/caught in the host handleInbound, so a throw here crashes
    // the host message handler. Object.hasOwn makes this a clean `false`.
    expect(() => isWebviewToHost({ ...valid(), key: "toString", value: "x" })).not.toThrow();
    expect(isWebviewToHost({ ...valid(), key: "toString", value: "x" })).toBe(false);
    expect(isWebviewToHost({ ...valid(), key: "constructor", value: "x" })).toBe(false);
  });

  it("rejects a value not in the key's enum (cross-key value rejected too)", () => {
    expect(isWebviewToHost({ ...valid(), value: "large" })).toBe(false); // large ∈ fontSize, not fontFamily
    expect(isWebviewToHost({ ...valid(), value: "nonsense" })).toBe(false);
    expect(
      isWebviewToHost({
        key: "quoll.editor.fontSize",
        value: "serif",
        protocol: PROTOCOL_VERSION,
        type: "update-config",
      })
    ).toBe(false);
  });

  it("rejects non-string key/value", () => {
    expect(isWebviewToHost({ ...valid(), key: 1 })).toBe(false);
    expect(isWebviewToHost({ ...valid(), value: 2 })).toBe(false);
  });
});

// ---------- isWebviewToHost / lint-diagnostics ----------

describe("isWebviewToHost — lint-diagnostics", () => {
  const wireDiag = (over: Record<string, unknown> = {}) => ({
    startLine: 2,
    startCharacter: 0,
    endLine: 2,
    endCharacter: 8,
    severity: "warning",
    code: "heading-increment",
    message: "Heading levels should increment by one.",
    ...over,
  });
  const msg = (diagnostics: unknown[]) => ({
    protocol: PROTOCOL_VERSION,
    type: "lint-diagnostics",
    diagnostics,
  });

  it("accepts a well-formed lint-diagnostics message", () => {
    expect(isWebviewToHost(msg([wireDiag()]))).toBe(true);
  });

  it("accepts an empty diagnostics array (the clear signal)", () => {
    expect(isWebviewToHost(msg([]))).toBe(true);
  });

  it("accepts severity info", () => {
    expect(isWebviewToHost(msg([wireDiag({ severity: "info" })]))).toBe(true);
  });

  it("rejects an unknown severity", () => {
    expect(isWebviewToHost(msg([wireDiag({ severity: "error" })]))).toBe(false);
  });

  it("rejects a non-integer coordinate", () => {
    expect(isWebviewToHost(msg([wireDiag({ startCharacter: 1.5 })]))).toBe(false);
  });

  it("rejects a negative coordinate", () => {
    expect(isWebviewToHost(msg([wireDiag({ startLine: -1 })]))).toBe(false);
  });

  it("rejects a coordinate above MAX_LINT_COORDINATE", () => {
    expect(
      isWebviewToHost(msg([wireDiag({ endLine: MAX_LINT_COORDINATE + 1, endCharacter: 0 })]))
    ).toBe(false);
  });

  it("rejects an inverted range (start after end)", () => {
    expect(isWebviewToHost(msg([wireDiag({ startLine: 5, endLine: 2 })]))).toBe(false);
    expect(
      isWebviewToHost(
        msg([wireDiag({ startLine: 2, startCharacter: 9, endLine: 2, endCharacter: 1 })])
      )
    ).toBe(false);
  });

  it("rejects a missing message field", () => {
    const d = wireDiag();
    delete (d as Record<string, unknown>).message;
    expect(isWebviewToHost(msg([d]))).toBe(false);
  });

  it("rejects a batch holding one empty message (vscode.Diagnostic throws on it)", () => {
    expect(isWebviewToHost(msg([wireDiag(), wireDiag({ message: "" })]))).toBe(false);
  });

  it("rejects an over-long message", () => {
    expect(
      isWebviewToHost(msg([wireDiag({ message: "x".repeat(MAX_LINT_MESSAGE_LENGTH + 1) })]))
    ).toBe(false);
  });

  it("rejects an over-long code", () => {
    expect(isWebviewToHost(msg([wireDiag({ code: "x".repeat(MAX_LINT_CODE_LENGTH + 1) })]))).toBe(
      false
    );
  });

  // VS Code forwards at most 1000 diagnostics per file to the Problems surface and
  // adds its own "Not showing N further…" marker only when a collection holds MORE
  // than that. A wire cap at or below 1000 would truncate before VS Code does, so no
  // marker would ever appear and the Problems mirror would be silently partial.
  it("keeps the diagnostics cap above VS Code's 1000-per-file Problems limit", () => {
    expect(MAX_LINT_DIAGNOSTICS).toBeGreaterThan(1000);
  });

  it("rejects an over-long diagnostics array", () => {
    const many = Array.from({ length: MAX_LINT_DIAGNOSTICS + 1 }, () => wireDiag());
    expect(isWebviewToHost(msg(many))).toBe(false);
  });

  it("rejects a non-array diagnostics field", () => {
    expect(isWebviewToHost({ ...msg([]), diagnostics: "nope" })).toBe(false);
  });

  it("rejects a sparse diagnostics array (holes must not bypass .every)", () => {
    const sparse: unknown[] = [wireDiag()];
    sparse.length = 3; // [wireDiag, <hole>, <hole>]
    expect(isWebviewToHost(msg(sparse))).toBe(false);
  });
});

// ---------- caret handoff (caret-report / caret-apply) ----------

const validCaretReport = () =>
  ({
    protocol: PROTOCOL_VERSION,
    type: "caret-report",
    line: 0,
    character: 0,
    selectedChars: 0,
  }) as const;

const validCaretApply = () =>
  ({
    protocol: PROTOCOL_VERSION,
    type: "caret-apply",
    line: 3,
    character: 7,
  }) as const;

describe("caret-report (webview→host)", () => {
  it("accepts a valid 0-based caret-report", () => {
    expect(isWebviewToHost(validCaretReport())).toBe(true);
  });

  it("accepts caret at the MAX_LINT_COORDINATE cap", () => {
    expect(
      isWebviewToHost({
        ...validCaretReport(),
        line: MAX_LINT_COORDINATE,
        character: MAX_LINT_COORDINATE,
      })
    ).toBe(true);
  });

  it("accepts a non-empty selectedChars up to the coordinate cap", () => {
    expect(isWebviewToHost({ ...validCaretReport(), selectedChars: 147 })).toBe(true);
    expect(isWebviewToHost({ ...validCaretReport(), selectedChars: MAX_LINT_COORDINATE })).toBe(
      true
    );
  });

  it.each([
    ["negative line", { line: -1, character: 0 }],
    ["negative character", { line: 0, character: -1 }],
    ["fractional line", { line: 1.5, character: 0 }],
    ["over-cap line", { line: MAX_LINT_COORDINATE + 1, character: 0 }],
    ["NaN character", { line: 0, character: Number.NaN }],
    ["string line", { line: "0", character: 0 }],
    ["negative selectedChars", { selectedChars: -1 }],
    ["fractional selectedChars", { selectedChars: 2.5 }],
    ["over-cap selectedChars", { selectedChars: MAX_LINT_COORDINATE + 1 }],
    ["NaN selectedChars", { selectedChars: Number.NaN }],
    ["string selectedChars", { selectedChars: "0" }],
  ])("rejects %s", (_label, patch) => {
    expect(isWebviewToHost({ ...validCaretReport(), ...patch })).toBe(false);
  });

  it("rejects a caret-report missing selectedChars", () => {
    const { selectedChars: _omit, ...withoutCount } = validCaretReport();
    expect(isWebviewToHost(withoutCount)).toBe(false);
  });

  it("is not accepted by the host→webview validator", () => {
    expect(isHostToWebview(validCaretReport())).toBe(false);
  });
});

describe("caret-apply (host→webview)", () => {
  it("accepts a valid 0-based caret-apply", () => {
    expect(isHostToWebview(validCaretApply())).toBe(true);
  });

  it("accepts caret at the MAX_LINT_COORDINATE cap", () => {
    expect(
      isHostToWebview({
        ...validCaretApply(),
        line: MAX_LINT_COORDINATE,
        character: MAX_LINT_COORDINATE,
      })
    ).toBe(true);
  });

  it.each([
    ["negative character", { line: 0, character: -1 }],
    ["fractional character", { line: 0, character: 2.2 }],
    ["over-cap character", { line: 0, character: MAX_LINT_COORDINATE + 1 }],
    ["missing character", { line: 0 }],
    ["string character", { line: 0, character: "7" }],
  ])("rejects %s", (_label, patch) => {
    // delete-to-missing for the "missing character" case
    const base = { ...validCaretApply(), ...patch } as Record<string, unknown>;
    if (!("character" in patch)) {
      delete base.character;
    }
    expect(isHostToWebview(base)).toBe(false);
  });

  it("is not accepted by the webview→host validator", () => {
    expect(isWebviewToHost(validCaretApply())).toBe(false);
  });
});

describe("isWebviewToHost: codex-context-handoff", () => {
  it("accepts a codex-context-handoff envelope (no payload fields)", () => {
    expect(isWebviewToHost({ protocol: PROTOCOL_VERSION, type: "codex-context-handoff" })).toBe(
      true
    );
  });
  it("rejects a mismatched protocol version", () => {
    expect(isWebviewToHost({ protocol: PROTOCOL_VERSION + 1, type: "codex-context-handoff" })).toBe(
      false
    );
  });
  it("still rejects an unknown message type", () => {
    expect(isWebviewToHost({ protocol: PROTOCOL_VERSION, type: "codex-nope" })).toBe(false);
  });
});

describe("isWebviewToHost: switch-to-text", () => {
  it("accepts a switch-to-text envelope (no payload fields)", () => {
    expect(isWebviewToHost({ protocol: PROTOCOL_VERSION, type: "switch-to-text" })).toBe(true);
  });
  it("rejects a wrong protocol version", () => {
    expect(isWebviewToHost({ protocol: PROTOCOL_VERSION + 1, type: "switch-to-text" })).toBe(false);
  });
  it("ignores unknown extra fields (forward-compat)", () => {
    expect(isWebviewToHost({ protocol: PROTOCOL_VERSION, type: "switch-to-text", x: 1 })).toBe(
      true
    );
  });
});

describe("isWebviewToHost: reset-config", () => {
  it("accepts a reset-config envelope (no payload fields)", () => {
    expect(isWebviewToHost({ protocol: PROTOCOL_VERSION, type: "reset-config" })).toBe(true);
  });
  it("rejects another or a missing protocol version", () => {
    expect(isWebviewToHost({ protocol: PROTOCOL_VERSION + 1, type: "reset-config" })).toBe(false);
    expect(isWebviewToHost({ type: "reset-config" })).toBe(false);
  });
  it("rejects an unknown neighbour, and the request in the host→webview direction", () => {
    expect(isWebviewToHost({ protocol: PROTOCOL_VERSION, type: "reset-all-config" })).toBe(false);
    expect(isHostToWebview({ protocol: PROTOCOL_VERSION, type: "reset-config" })).toBe(false);
  });
});

describe("buildSwitchToTextMessage", () => {
  it("produces the envelope-only shape", () => {
    expect(buildSwitchToTextMessage()).toEqual({
      protocol: PROTOCOL_VERSION,
      type: "switch-to-text",
    });
  });
  it("produces a message that passes isWebviewToHost", () => {
    expect(isWebviewToHost(buildSwitchToTextMessage())).toBe(true);
  });
});

describe("format-command message", () => {
  it("builds a valid envelope", () => {
    const m = buildFormatCommandMessage("bold");
    expect(m).toEqual({ protocol: PROTOCOL_VERSION, type: "format-command", action: "bold" });
    expect(isHostToWebview(m)).toBe(true);
  });

  it("accepts every action", () => {
    // Derived from FORMAT_ACTIONS so the wire validator is checked against the
    // same list the builder's type comes from — a new action cannot be added to
    // the union while the validator's Set silently keeps rejecting it.
    expect(FORMAT_ACTIONS.length).toBeGreaterThan(0);
    for (const a of FORMAT_ACTIONS) {
      expect(isHostToWebview(buildFormatCommandMessage(a))).toBe(true);
    }
  });

  it("is exactly the five actions the protocol currently defines", () => {
    // Deliberately duplicates the literal list (not derived from FORMAT_ACTIONS):
    // the derived loop above only catches drift in the *consuming* logic
    // (validator/builder out of sync with the array), not corruption of the
    // array's own contents (a dropped/typo'd/duplicated action). This is the
    // one place that pins the actual values.
    //
    // Scope note: this pins the TypeScript array only. package.json's keybinding
    // `args` and the command title enumerate the same actions in plain JSON and
    // are checked by nothing — see the FORMAT_ACTIONS JSDoc. Do not read this
    // test's name as covering them.
    expect(FORMAT_ACTIONS).toEqual(["bold", "italic", "code", "strike", "link"]);
  });

  it("rejects an unknown action", () => {
    expect(
      isHostToWebview({ protocol: PROTOCOL_VERSION, type: "format-command", action: "underline" })
    ).toBe(false);
  });

  it("rejects a missing action", () => {
    expect(isHostToWebview({ protocol: PROTOCOL_VERSION, type: "format-command" })).toBe(false);
  });
});

describe("format-document message", () => {
  it("builds a valid envelope", () => {
    const m = buildFormatDocumentMessage();
    expect(m).toEqual({ protocol: PROTOCOL_VERSION, type: "format-document" });
    expect(isHostToWebview(m)).toBe(true);
  });

  it("accepts a well-formed format-document message at the boundary", () => {
    expect(isHostToWebview(buildFormatDocumentMessage())).toBe(true);
  });

  it("rejects a format-document message with a wrong protocol version", () => {
    expect(isHostToWebview({ protocol: PROTOCOL_VERSION + 1, type: "format-document" })).toBe(
      false
    );
  });
});

describe("save-flush messages", () => {
  it("builds and accepts a host→webview save-flush at the boundary", () => {
    const m = buildSaveFlushMessage("7");
    expect(m).toEqual({ protocol: PROTOCOL_VERSION, type: "save-flush", requestId: "7" });
    expect(isHostToWebview(m)).toBe(true);
    expect(isWebviewToHost(m)).toBe(false);
  });

  it("builds and accepts a webview→host save-flush-done at the boundary", () => {
    const m = buildSaveFlushDoneMessage("7");
    expect(m).toEqual({ protocol: PROTOCOL_VERSION, type: "save-flush-done", requestId: "7" });
    expect(isWebviewToHost(m)).toBe(true);
    expect(isHostToWebview(m)).toBe(false);
  });

  it("accepts a maximum-length requestId and rejects an over-long or non-string one", () => {
    const max = stringOfLength(MAX_REQUEST_ID_LENGTH);
    expect(isHostToWebview(buildSaveFlushMessage(max))).toBe(true);
    expect(isWebviewToHost(buildSaveFlushDoneMessage(max))).toBe(true);
    for (const requestId of [undefined, 7, `${max}a`]) {
      expect(isHostToWebview({ ...buildSaveFlushMessage("1"), requestId })).toBe(false);
      expect(isWebviewToHost({ ...buildSaveFlushDoneMessage("1"), requestId })).toBe(false);
    }
  });
});

describe.each([
  ["switch-command", buildSwitchCommandMessage],
  ["switch-aborted", buildSwitchAbortedMessage],
] as const)("%s message", (type, build) => {
  it("builds and accepts the envelope", () => {
    expect(build()).toEqual({ protocol: PROTOCOL_VERSION, type });
    expect(isHostToWebview(build())).toBe(true);
  });

  it("rejects extra or missing fields", () => {
    expect(isHostToWebview({ ...build(), extra: true })).toBe(false);
    expect(isHostToWebview({ type })).toBe(false);
    expect(isHostToWebview({ protocol: PROTOCOL_VERSION })).toBe(false);
    expect(isHostToWebview({ protocol: PROTOCOL_VERSION + 1, type })).toBe(false);
  });
});

describe("protocol 3 messages are obsolete", () => {
  it("rejects the previous envelope in both directions", () => {
    expect(isHostToWebview({ ...validDocument(), protocol: 3 })).toBe(false);
    expect(isWebviewToHost({ ...validReady(), protocol: 3 })).toBe(false);
  });
});

describe("paste-plain message", () => {
  it("builds and accepts a plain-text message", () => {
    const m = buildPastePlainMessage("x");
    expect(m).toEqual({ protocol: PROTOCOL_VERSION, type: "paste-plain", text: "x" });
    expect(isHostToWebview(m)).toBe(true);
  });

  it("rejects missing text", () => {
    expect(isHostToWebview({ protocol: PROTOCOL_VERSION, type: "paste-plain" })).toBe(false);
  });

  it.each([null, undefined, 1, true, {}, []])("rejects non-string text %p", (text) => {
    expect(isHostToWebview({ protocol: PROTOCOL_VERSION, type: "paste-plain", text })).toBe(false);
  });
});

// ---------- view state (view-state-save / view-state-restore) ----------

const validViewState = (): ViewStateWire => ({
  docLength: 40,
  docHash: "0123abcd",
  anchor: 3,
  head: 5,
  scrollAnchor: 8,
  scrollOffset: 12,
  folds: [
    [8, 22],
    [17, 22],
  ],
});

describe("isViewStateWire", () => {
  it("accepts a well-formed state including nested folds", () => {
    expect(isViewStateWire(validViewState())).toBe(true);
  });

  it("accepts an empty folds array and the fold cap", () => {
    expect(isViewStateWire({ ...validViewState(), folds: [] })).toBe(true);
    const folds = Array.from({ length: MAX_VIEW_STATE_FOLDS }, () => [1, 2] as [number, number]);
    expect(isViewStateWire({ ...validViewState(), folds })).toBe(true);
  });

  it("rejects more than MAX_VIEW_STATE_FOLDS folds", () => {
    const folds = Array.from(
      { length: MAX_VIEW_STATE_FOLDS + 1 },
      () => [1, 2] as [number, number]
    );
    expect(MAX_VIEW_STATE_FOLDS).toBe(500);
    expect(isViewStateWire({ ...validViewState(), folds })).toBe(false);
  });

  it.each([
    ["from === to", [[5, 5]]],
    ["from > to", [[6, 5]]],
    ["to > docLength", [[5, 41]]],
    ["negative from", [[-1, 5]]],
    ["fractional to", [[1, 2.5]]],
    ["three-tuple", [[1, 2, 3]]],
    ["one-tuple", [[1]]],
    ["non-array fold", [{ from: 1, to: 2 }]],
    ["undefined entry", [undefined, [1, 2]]],
    [
      "sparse hole",
      (() => {
        const a: unknown[] = [];
        a[1] = [1, 2];
        return a;
      })(),
    ],
  ])("rejects a fold with %s", (_label, folds) => {
    expect(isViewStateWire({ ...validViewState(), folds })).toBe(false);
  });

  it.each(["docLength", "anchor", "head", "scrollAnchor"] as const)(
    "rejects a bad integer %s",
    (key) => {
      for (const bad of [-1, 1.5, MAX_LINT_COORDINATE + 1, Number.NaN, "1", null, undefined]) {
        const v = { ...validViewState(), docLength: MAX_LINT_COORDINATE, [key]: bad };
        expect(isViewStateWire(v)).toBe(false);
      }
    }
  );

  it("accepts integer fields at the coordinate cap", () => {
    expect(
      isViewStateWire({
        ...validViewState(),
        docLength: MAX_LINT_COORDINATE,
        anchor: MAX_LINT_COORDINATE,
        head: MAX_LINT_COORDINATE,
        scrollAnchor: MAX_LINT_COORDINATE,
      })
    ).toBe(true);
  });

  it.each([-28.5, 0.25, 0, -MAX_LINT_COORDINATE, MAX_LINT_COORDINATE])(
    "accepts scrollOffset %p",
    (scrollOffset) => {
      expect(isViewStateWire({ ...validViewState(), scrollOffset })).toBe(true);
    }
  );

  it.each([
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    "1",
    MAX_LINT_COORDINATE + 1,
    -MAX_LINT_COORDINATE - 1,
  ])("rejects scrollOffset %p", (scrollOffset) => {
    expect(isViewStateWire({ ...validViewState(), scrollOffset })).toBe(false);
  });

  it.each(["anchor", "head", "scrollAnchor"] as const)("rejects %s > docLength", (key) => {
    expect(isViewStateWire({ ...validViewState(), [key]: 41 })).toBe(false);
  });

  it.each(["0123ABCD", "0123abc", "0123abcde", "0123abcg", 12345678, ""])(
    "rejects docHash %p",
    (docHash) => {
      expect(isViewStateWire({ ...validViewState(), docHash })).toBe(false);
    }
  );

  it.each([null, undefined, "x", [], 1])("rejects non-object %p", (v) => {
    expect(isViewStateWire(v)).toBe(false);
  });
});

describe("view-state-restore (host→webview)", () => {
  it("builds and accepts a restore with a state", () => {
    const m = buildViewStateRestoreMessage(validViewState());
    expect(m).toEqual({
      protocol: PROTOCOL_VERSION,
      type: "view-state-restore",
      state: validViewState(),
    });
    expect(isHostToWebview(m)).toBe(true);
  });

  it("builds and accepts a restore with state null", () => {
    const m = buildViewStateRestoreMessage(null);
    expect(m).toEqual({ protocol: PROTOCOL_VERSION, type: "view-state-restore", state: null });
    expect(isHostToWebview(m)).toBe(true);
  });

  it("rejects a restore with state missing or malformed", () => {
    expect(isHostToWebview({ protocol: PROTOCOL_VERSION, type: "view-state-restore" })).toBe(false);
    expect(
      isHostToWebview({
        protocol: PROTOCOL_VERSION,
        type: "view-state-restore",
        state: { ...validViewState(), anchor: 41 },
      })
    ).toBe(false);
  });

  it("is not accepted by the webview→host validator", () => {
    expect(isWebviewToHost(buildViewStateRestoreMessage(null))).toBe(false);
  });
});

describe("view-state-save (webview→host)", () => {
  const save = () => ({
    protocol: PROTOCOL_VERSION,
    type: "view-state-save",
    state: validViewState(),
  });

  it("accepts a valid save", () => {
    expect(isWebviewToHost(save())).toBe(true);
  });

  it("rejects a save with state null, missing or malformed", () => {
    expect(isWebviewToHost({ ...save(), state: null })).toBe(false);
    expect(isWebviewToHost({ protocol: PROTOCOL_VERSION, type: "view-state-save" })).toBe(false);
    expect(isWebviewToHost({ ...save(), state: { ...validViewState(), docHash: "x" } })).toBe(
      false
    );
  });

  it("is not accepted by the host→webview validator", () => {
    expect(isHostToWebview(save())).toBe(false);
  });
});

describe("can-store message", () => {
  it("goes from the page to the host, with a boolean", () => {
    const m = buildCanStoreMessage(false);
    expect(m).toEqual({ protocol: PROTOCOL_VERSION, type: "can-store", value: false });
    expect(isWebviewToHost(m)).toBe(true);
    expect(isHostToWebview(m)).toBe(false);
    for (const value of [undefined, null, 1, "true"]) {
      expect(isWebviewToHost({ ...m, value })).toBe(false);
    }
  });
});

describe("kept-text messages", () => {
  const kept = (over: Record<string, unknown> = {}) => ({
    ...buildKeptTextMessage("id-1", { name: "notes/a.md", texts: ["one", "two"], complete: true }),
    ...over,
  });

  it("builds and accepts each message in its own direction only", () => {
    expect(kept()).toEqual({
      protocol: PROTOCOL_VERSION,
      type: "kept-text",
      id: "id-1",
      name: "notes/a.md",
      texts: ["one", "two"],
      complete: true,
    });
    expect(isWebviewToHost(kept())).toBe(true);
    expect(isHostToWebview(kept())).toBe(false);
    for (const m of [buildAliveMessage(), buildKeptTextDoneMessage("id-1", false)]) {
      expect(isHostToWebview(m)).toBe(true);
      expect(isWebviewToHost(m)).toBe(false);
    }
  });

  it("accepts no text (the loss note) and up to three", () => {
    expect(isWebviewToHost(kept({ texts: [] }))).toBe(true);
    expect(isWebviewToHost(kept({ texts: ["a", "b", "c"] }))).toBe(true);
  });

  it("rejects an empty, a double, a fourth, a missing and a non-string text", () => {
    // biome-ignore lint/suspicious/noSparseArray: a hole is what a forged payload can carry.
    for (const texts of [["a", ""], ["a", "a"], ["a", "b", "c", "d"], [, "a"], [1], "a", null]) {
      expect(isWebviewToHost(kept({ texts }))).toBe(false);
    }
  });

  it("bounds the texts together, the id and the name", () => {
    const half = stringOfLength(MAX_KEPT_LENGTH / 2);
    expect(isWebviewToHost(kept({ texts: [half, `b${half.slice(1)}`] }))).toBe(true);
    expect(isWebviewToHost(kept({ texts: [half, `b${half}`] }))).toBe(false);
    expect(isWebviewToHost(kept({ id: stringOfLength(MAX_REQUEST_ID_LENGTH + 1) }))).toBe(false);
    expect(isWebviewToHost(kept({ name: stringOfLength(MAX_HREF_LENGTH) }))).toBe(true);
    expect(isWebviewToHost(kept({ name: stringOfLength(MAX_HREF_LENGTH + 1) }))).toBe(false);
  });

  it("rejects a wrong id, name or complete, and a malformed answer", () => {
    for (const over of [{ id: 1 }, { name: undefined }, { complete: "yes" }]) {
      expect(isWebviewToHost(kept(over))).toBe(false);
    }
    const done = buildKeptTextDoneMessage("id-1", true);
    expect(isHostToWebview({ ...done, ok: 1 })).toBe(false);
    expect(isHostToWebview({ ...done, id: undefined })).toBe(false);
  });
});
