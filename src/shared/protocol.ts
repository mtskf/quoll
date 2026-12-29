/**
 * Versioned typed message protocol between the extension host and the webview.
 *
 * Why a single Document variant (and not Revive / Update):
 *   The host is the canonical owner of the document. Every content push to the
 *   webview is the *same* operation — "here is the authoritative snapshot at
 *   docVersion N" — regardless of what triggered it (initial mount, panel
 *   revive, external editor change, or echo of a webview-accepted edit). The
 *   webview's reaction is identical in all four cases: replace editor state
 *   with content, apply theme, update write capability, drop if stale. The
 *   legacy `reason` discriminator is gone from the type — see
 *   `DocumentMessage` JSDoc below for the validator pass-through and emitter
 *   key-set pin.
 *
 * Why baseDocVersion (and not docVersion / nextDocVersion) on Edit:
 *   The host owns docVersion (it derives from VS Code's native
 *   TextDocument.version). The webview cannot mint version numbers — it can
 *   only declare "this is the version I was editing on top of." The host
 *   accepts the edit iff baseDocVersion === lastAppliedDocVersion; on accept
 *   it calls applyEdit, reads the resulting TextDocument.version as the new
 *   lastAppliedDocVersion, and pushes the next authoritative Document.
 *
 * Why a separate `protocol` envelope field:
 *   `protocol: PROTOCOL_VERSION` is the negotiation point for any incompatible
 *   change (a new REQUIRED field is one — version 2 added `DocumentMessage.eol`,
 *   version 3 the Edit id pair `EditMessage.editId` / `DocumentMessage.settledEditId`).
 *   Peers detect a mismatch at the boundary before parsing the payload.
 *
 * Rules for this module:
 *   - No imports beyond TypeScript itself. No `vscode`, no `react`, no DOM.
 *     Both sides of the bridge consume it; either-side-only dependencies break
 *     the other side's build.
 *   - Validators are hand-rolled, and stay so as the module grows. It is the
 *     single wire contract for two discriminated unions — `HostToWebview` and
 *     `WebviewToHost` — and most of its bytes are the per-variant JSDoc pinning
 *     each field's provenance and bounds, not validator boilerplate a schema
 *     library would absorb. A dependency here would also break the no-imports
 *     rule above, since BOTH sides of the bridge consume this module.
 */

export const PROTOCOL_VERSION = 4;

/** Hard cap on inbound webview→host content payload length, measured in UTF-16
 *  code units (i.e. `String.prototype.length`). 4 * 1024 * 1024 code units is
 *  larger than any realistic Markdown note while small enough to bound
 *  webview→host abuse. Note: this is character count, not byte count — UTF-8
 *  wire size is 1–3× the code-unit count (BMP CJK 3 bytes / 1 code unit is
 *  the upper bound; non-BMP surrogate pairs land at 4 bytes / 2 code units
 *  = 2×). Symmetric with MAX_HREF_LENGTH below.
 *
 *  Directionality: this cap applies only to `EditMessage.content` (webview →
 *  host). It does NOT apply to `DocumentMessage.content` (host → webview)
 *  because the host is the canonical source of document content — its payload
 *  is `canonicalDocumentText(document)` (the host's `TextDocument.getText()`
 *  normalized to the document's `eol`) and is not a webview-controlled abuse
 *  vector. Capping host→webview content would
 *  silently fail the seed path for any Markdown file larger than the cap, so
 *  the boundary check on that side is `typeof content === "string"` only. */
export const MAX_CONTENT_LENGTH = 4 * 1024 * 1024;

/** Hard cap on inbound webview→host `open-external` href length, measured
 *  in UTF-16 code units (i.e. `String.prototype.length`). 8192 code units
 *  is larger than every URL the C0 / RFC 3986 fragments we accept can
 *  produce while small enough to bound webview→host abuse. Note: this is
 *  character count, not byte count — UTF-8 wire size is 1–3× the code-
 *  unit count (BMP CJK 3 bytes / 1 code unit is the upper bound; non-BMP
 *  surrogate pairs land at 4 bytes / 2 code units = 2×).
 *  Symmetric with MAX_CONTENT_LENGTH's directionality posture — applies
 *  only to webview→host. */
export const MAX_HREF_LENGTH = 8 * 1024;

/** Hard cap on a webview→host line number in a `context-handoff`. 1-based.
 *  0x7fffffff (max 32-bit signed) far exceeds any real Markdown file's line
 *  count while bounding a forged/abusive value. Lines are clamped again
 *  host-side to the live document's line count (the authoritative bound). */
// Exported for tests.
export const MAX_LINE_NUMBER = 0x7fffffff;

/** Hard cap on the 1-based line/column suffix of an `open-code-reference`
 *  request (`src/foo.ts:42` / `:42:7`). 10,000,000 far exceeds any real
 *  source file's line count while bounding a forged/abusive value. Shared by
 *  the webview-side parser (parseCodeReference) and the host validator
 *  (isWebviewToHost) so a value the parser accepts is never silently
 *  rejected at the host boundary (a dead click). */
export const MAX_CODE_REFERENCE_LINE = 10_000_000;

/** Hard cap on the number of lint diagnostics in one inbound `lint-diagnostics`
 *  message. The webview computes advisory lint over the raw Markdown; a
 *  pathological document (e.g. hundreds of trailing-space lines) stays well
 *  under this, while the cap bounds a forged/abusive payload from a
 *  compromised webview. Symmetric with the other webview→host bounds.
 *  Must stay above 1000, VS Code's per-file Problems limit: at or below it
 *  VS Code's own "Not showing N further…" marker never appears and the
 *  Problems mirror becomes silently partial. See the MARK_BY_SEVERITY comment
 *  in webview/cm/lint/extension.ts; pinned in test/shared/protocol.test.ts. */
export const MAX_LINT_DIAGNOSTICS = 2000;

/** Hard cap on a single lint diagnostic's `message` length, in UTF-16 code
 *  units. First-party rule messages are short sentences; 1024 is generous
 *  headroom while bounding abuse. */
export const MAX_LINT_MESSAGE_LENGTH = 1024;

/** Hard cap on a single lint diagnostic's `code` (stable rule id) length. */
// Exported for tests.
export const MAX_LINT_CODE_LENGTH = 128;

/** Upper cap on each 0-based line/character coordinate in a `lint-diagnostics`
 *  entry. 0x7fffffff (max 32-bit signed) far exceeds any real document's line
 *  count / line length while bounding a forged/abusive value — symmetric with
 *  `MAX_LINE_NUMBER` for `context-handoff`. Defense-in-depth at the protocol
 *  boundary: the conversion stays host-document-independent (no clamp against a
 *  live document), so the cap is the only bound on a coordinate. */
export const MAX_LINT_COORDINATE = 0x7fffffff;

/** Hard cap on a pasted/dropped image's DECODED byte length — the reject
 *  threshold. 10 MiB bounds abuse while covering screenshots/photos. Authoritative
 *  enforcement is host-side after base64 decode (src/extension/image/image-ingest.ts). */
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

/** Transfer headroom above the reject threshold. A *slightly* oversized image
 *  must still REACH the host so it can answer with a precise "too-large" toast,
 *  rather than being silently dropped at the validator below. Grossly oversized
 *  images (whose base64 would exceed MAX_IMAGE_DATA_LENGTH) are dropped
 *  webview-side (console.warn) — a degenerate case, documented in the
 *  security-audit note. */
const IMAGE_TRANSFER_CEILING_BYTES = MAX_IMAGE_BYTES + 4 * 1024 * 1024;

/** Hard cap on the inbound `image-write` base64 payload length, in UTF-16 code
 *  units. base64 inflates bytes by 4/3; +3 absorbs the padding tail. Sized from
 *  IMAGE_TRANSFER_CEILING_BYTES (not MAX_IMAGE_BYTES) so the host reliably
 *  receives the 10–14 MiB band and emits the too-large toast. */
export const MAX_IMAGE_DATA_LENGTH = Math.ceil(IMAGE_TRANSFER_CEILING_BYTES / 3) * 4 + 3;

/** Hard cap on side-channel request IDs, which contain a nonce and a counter. */
// Exported for tests.
export const MAX_REQUEST_ID_LENGTH = 64;

/** Hard cap on the texts of one `kept-text` together, in UTF-16 code units. The
 *  page keeps no more than this: the host would refuse the rest for ever. */
export const MAX_KEPT_LENGTH = 16 * 1024 * 1024;

/** At most the view's text, a held edit and a discarded draft. */
const MAX_KEPT_TEXTS = 3;

/** Bound the reply size and the work CodeMirror does to filter a listing. */
export const MAX_DIRECTORY_ENTRIES = 1000;

type Envelope = { protocol: typeof PROTOCOL_VERSION };

// ---------- Editor-preset settings (shared source of truth) ----------

/** The four preset-only editor-surface settings and their allowed ids. ONE
 *  source of truth for both directions: the host→webview `EditorConfigMessage`
 *  field validators and the webview→host `update-config` key+value validator
 *  read it, so a new id can never be accepted on one side and rejected on the
 *  other. Defaults are NOT positional here — see `EDITOR_PREF_DEFAULTS` for the
 *  default id of each key. Keys are the exact dotted config ids in
 *  package.json's contributes.configuration. */
export const EDITOR_PREF_ENUMS = {
  "quoll.editor.fontFamily": ["default", "serif", "sans", "mono"],
  "quoll.editor.fontSize": ["small", "default", "large", "x-large"],
  "quoll.editor.lineHeight": ["compact", "cozy", "roomy"],
  "quoll.editor.contentWidth": ["narrow", "medium", "wide"],
} as const satisfies Record<string, readonly string[]>;

/** Default id per key = today's rendering (Font/Size Default, Line-height Cozy,
 *  Content-width Medium). Single source consumed by host readers, the webview
 *  field, AND the package.json crosscheck test. */
export const EDITOR_PREF_DEFAULTS = {
  "quoll.editor.fontFamily": "default",
  "quoll.editor.fontSize": "default",
  "quoll.editor.lineHeight": "cozy",
  "quoll.editor.contentWidth": "medium",
} as const satisfies {
  [K in keyof typeof EDITOR_PREF_ENUMS]: (typeof EDITOR_PREF_ENUMS)[K][number];
};

export type EditorPrefKey = keyof typeof EDITOR_PREF_ENUMS;
export type FontFamilyPref = (typeof EDITOR_PREF_ENUMS)["quoll.editor.fontFamily"][number];
export type FontSizePref = (typeof EDITOR_PREF_ENUMS)["quoll.editor.fontSize"][number];
export type LineHeightPref = (typeof EDITOR_PREF_ENUMS)["quoll.editor.lineHeight"][number];
export type ContentWidthPref = (typeof EDITOR_PREF_ENUMS)["quoll.editor.contentWidth"][number];

const EDITOR_PREF_VALUE_SETS: Record<EditorPrefKey, ReadonlySet<string>> = {
  "quoll.editor.fontFamily": new Set(EDITOR_PREF_ENUMS["quoll.editor.fontFamily"]),
  "quoll.editor.fontSize": new Set(EDITOR_PREF_ENUMS["quoll.editor.fontSize"]),
  "quoll.editor.lineHeight": new Set(EDITOR_PREF_ENUMS["quoll.editor.lineHeight"]),
  "quoll.editor.contentWidth": new Set(EDITOR_PREF_ENUMS["quoll.editor.contentWidth"]),
};

/** True iff `key` is one of the 4 allowlisted keys AND `value` is a string in
 *  that key's id set. Object.hasOwn (NOT `key in`) so a prototype key
 *  ("toString"/"constructor") is rejected instead of indexing a Function and
 *  throwing. Shared by the editor-config field checks and the update-config
 *  value check so the host can never accept an id the webview enum does not know. */
export function isPrefValue(key: string, value: unknown): boolean {
  if (!Object.hasOwn(EDITOR_PREF_VALUE_SETS, key)) {
    return false;
  }
  return typeof value === "string" && EDITOR_PREF_VALUE_SETS[key as EditorPrefKey].has(value);
}

// ---------- Host → Webview ----------

/** The theme signal carried on `document` + `theme` messages. A 1:1 encoding of
 *  VS Code's `ColorThemeKind` (Light / Dark / HighContrast / HighContrastLight)
 *  — the host maps its enum onto these four values (see
 *  `src/extension/session/theme-kind.ts`) and carries the FULL kind with no
 *  information loss at the boundary. `HighContrast` is HC *Black* (a dark HC
 *  theme) → `"hc-dark"`; `HighContrastLight` → `"hc-light"`. The webview rounds
 *  BOTH `hc-*` values down to a single `.hc-theme` CSS class (display-only — the
 *  escape hatch neutralises the palette to host `--vscode-*` tokens, which
 *  already differ between the two HC kinds). Keeping `hc-dark`/`hc-light`
 *  distinct on the wire means a future per-HC-kind tune needs no protocol
 *  migration. Replaced the prior boolean dark/light flag, which could not
 *  distinguish HC from Light and forced HC onto the `.light-theme` palette. */
// Exported for tests.
export const THEME_KINDS = ["dark", "light", "hc-dark", "hc-light"] as const;
export type ThemeKind = (typeof THEME_KINDS)[number];

const THEME_KIND_SET: ReadonlySet<string> = new Set(THEME_KINDS);

/** True iff `value` is one of the four allowlisted ThemeKind literals. Boundary
 *  guard for the `document` / `theme` validators (mirrors `isPrefValue`'s
 *  `new Set` posture). */
function isThemeKind(value: unknown): value is ThemeKind {
  return typeof value === "string" && THEME_KIND_SET.has(value);
}

/** The two line separators a VS Code `TextDocument` can have (`EndOfLine.LF` /
 *  `EndOfLine.CRLF`). A bare `"\r"` is not a document EOL — VS Code never
 *  produces a CR-only document. */
const DOCUMENT_EOLS = ["\n", "\r\n"] as const;
export type DocumentEol = (typeof DOCUMENT_EOLS)[number];

const DOCUMENT_EOL_SET: ReadonlySet<string> = new Set(DOCUMENT_EOLS);

/** True iff `value` is one of the two allowlisted DocumentEol literals.
 *  Boundary guard for the `document` validator (same `new Set` posture as
 *  `isThemeKind`). */
function isDocumentEol(value: unknown): value is DocumentEol {
  return typeof value === "string" && DOCUMENT_EOL_SET.has(value);
}

/** Authoritative document snapshot. The host posts a Document on every
 *  observed change — initial mount, panel revive, external edit, or echo
 *  of a webview-accepted edit. The webview's reaction is identical across
 *  origins: replace editor state with `content`, apply theme, update
 *  write capability, drop if `docVersion` is stale relative to its
 *  current displayed state.
 *
 *  Document carries no `reason` discriminator. The validator ignores
 *  unknown extra fields (forward-compat) and `buildDocumentMessage` is
 *  pinned by the key-set test in
 *  test/extension/session/document-message.test.ts to never emit `reason`.
 *  Host and webview always ship together in one `.vsix`, so the wire
 *  never holds mismatched peers and `PROTOCOL_VERSION` did not need to
 *  bump for the `reason` removal (dropping a field the receiver ignores).
 *
 *  `eol` is the document's line separator (`TextDocument.eol`), REQUIRED.
 *  The webview never infers it from `content`: a document with no line break
 *  carries no evidence of its EOL, and an inferred LF there made the first
 *  Enter in a no-newline CRLF document post `\n`, which the host canonicalised
 *  to `\r\n` — the byte-exact ack then failed and the webview reseeded,
 *  visibly rewinding keystrokes typed in flight. Adding a required field is an
 *  incompatible change, hence `PROTOCOL_VERSION` 2.
 *
 *  `content` is `canonicalDocumentText(document)` — `TextDocument.getText()`
 *  normalized to the document's `eol` (identical to `getText()` for the
 *  uniform documents VS Code produces) — and is intentionally not size-capped
 *  at the protocol layer — see MAX_CONTENT_LENGTH for the directionality
 *  rationale.
 *
 *  `externalEpoch` + `epochGeneration` are both REQUIRED — a Document missing
 *  either is a boundary-INVALID message. Requiring them did not bump
 *  `PROTOCOL_VERSION`, unlike `eol`: `buildDocumentMessage` already emitted
 *  both before version 2 existed, so every version-2 host sends the pair and
 *  the stricter validator rejects no message a conforming host produces.
 *  Semantics (S3a plumbs them; S3b consumes them): `externalEpoch` is host-owned and monotonic WITHIN one host
 *  session (starts at 0), advancing whenever document content changed by
 *  anything other than the webview's own acked edit lineage; `epochGeneration`
 *  is a per-host-session nonce (minted once at session start — a counter-salted
 *  timestamp) that identifies WHICH host session's epoch counter it is, so a
 *  webview surviving a host restart can tell an epoch regression across
 *  generations from a real advance. Identity, not ordering — never compared for
 *  magnitude.
 *
 *  `settledEditId` is the highest `EditMessage.editId` this host session has
 *  received (0 before the first Edit) — REQUIRED, hence `PROTOCOL_VERSION` 3.
 *  For the webview session that minted those ids it reads as "the host is done
 *  with every Edit up to this id" — DONE, not saved: the Edit was applied,
 *  refused, or dropped (a stashed Edit replaced by a newer one is dropped
 *  without a verdict of its own). That holds because the host emits a Document
 *  only while its write lock is free, and with the lock free no received Edit
 *  is still waiting (it was judged on arrival, or held under the lock and
 *  resolved by the settlement or recovery that released it).
 *
 *  It is NOT comparable across a whole `epochGeneration`: ids are minted per
 *  webview session (a reloaded webview restarts at 1) while the host's mark
 *  never goes down within its session, so after a reload the mark can exceed
 *  ids the new webview has not sent yet. A consumer must mint above the last
 *  `settledEditId` it has seen before it compares — the webview does
 *  (cm/edit-sync.ts `onHostSnapshot`), and reads the mark to tell a Document
 *  produced before the host judged its in-flight Edit from that Edit's answer. */
export type DocumentMessage = Envelope & {
  type: "document";
  content: string;
  docVersion: number;
  themeKind: ThemeKind;
  canWrite: boolean;
  eol: DocumentEol;
  externalEpoch: number;
  epochGeneration: number;
  settledEditId: number;
};

/** Theme change only — no content, no version. Pushed on
 *  onDidChangeActiveColorTheme. */
export type ThemeMessage = Envelope & {
  type: "theme";
  themeKind: ThemeKind;
};

/** Host→webview editor-surface preference push. Independent of the document
 *  lifecycle (it carries no content / version), so it is delivered as its own
 *  message rather than folded into DocumentMessage: a settings change must not
 *  force a full document reseed. Pushed at seed time and on
 *  workspace.onDidChangeConfiguration. Carries every editor-surface setting —
 *  the opt-in advisory-lint gutter, the opt-in advisory prose lint, the native-
 *  spellcheck toggle, and the four typography presets — modelled to grow (add
 *  fields, keep the type) as more editor-surface settings appear. */
export type EditorConfigMessage = Envelope & {
  type: "editor-config";
  lintGutter: boolean;
  proseLint: boolean;
  spellcheck: boolean;
  fontFamily: FontFamilyPref;
  fontSize: FontSizePref;
  lineHeight: LineHeightPref;
  contentWidth: ContentWidthPref;
};

/** Host→webview one-shot caret apply: the caret the user left in the
 *  same-URI text editor lands in Quoll. Two delivery paths: on the panel's
 *  active edge (`onDidChangeViewState`, `.active` false→true) ONLY when the
 *  text editor supplied a caret since the panel was last active (the host's
 *  `pendingTextCaret`), and on `ready` for a text→Quoll switch caret. A plain
 *  reveal (another tab, another document, hide/show) posts none, so the
 *  webview keeps its selection. When posted, the webview collapses its
 *  selection to the carried point. 0-based `{line, character}` (VS Code `Position`
 *  convention). A PURE SIDE CHANNEL — the webview applies it with a
 *  selection-only `view.dispatch` and NEVER posts an Edit in response (the
 *  apply→selectionSet→report round-trip is doc-neutral and suppressed by the
 *  `applyingRemoteCaret` flag). The webview re-clamps to its live document. */
export type CaretApplyMessage = Envelope & {
  type: "caret-apply";
  line: number;
  character: number;
};

/** Host→webview result of an `image-write` request. `ok` is true only when the
 *  host validated, sniffed, and wrote the file; `relativePath` (present iff ok)
 *  is the document-relative markdown destination the webview inserts. The failure
 *  arm carries no reason string: the host usually surfaces its own toast, and the
 *  webview clears the pending entry either way.
 *
 *  "Usually" is load-bearing: this arm is NOT reliably reported to the user, and
 *  ok:false is not even reliably a refusal. So the webview logs it independently
 *  rather than trusting it — the cases, and why they are indistinguishable from
 *  here, are set out at that call site (`cm/image/image-paste.ts`, resolve()).
 *  Widening this arm with a reason enum would be a protocol change; do not add
 *  one for logging alone. */
export type ImageWriteResultMessage = Envelope & {
  type: "image-write-result";
  requestId: string;
} & ({ ok: true; relativePath: string } | { ok: false; relativePath?: undefined });

export type DirectoryEntry = { name: string; kind: "file" | "directory" };

/** A refused lookup returns an empty listing. A failed lookup returns null. */
export type DirectoryListingMessage = Envelope & {
  type: "directory-listing";
  requestId: string;
  entries: DirectoryEntry[] | null;
};

/** The inline-formatting action set — the SINGLE SOURCE OF TRUTH for it.
 *  Everything downstream derives from this array rather than restating it:
 *  `FormatAction` below, the wire validator's `FORMAT_ACTION_SET`, the host
 *  command's argument guard + its "one of …" toast
 *  (`src/extension/commands/format-commands.ts`), and the webview's dispatch
 *  (`src/webview/cm/inline/inline-formatting-commands.ts`). Restating the list
 *  anywhere is what let an action exist on the wire while `normalizeFormatAction`
 *  still rejected it — a silent no-op the type-checker could not see.
 *
 *  Adding an action here is deliberately NOT free: the webview's `MARKERS`
 *  record (keyed by `Exclude<FormatAction, "link">`) and the E2E wire mirror
 *  (`test/extension/e2e/types.ts`, pinned by `AssertEqual<HostToWebview, …>`)
 *  both fail `pnpm compile` until they account for it. That is the point — the
 *  sites that need real work are the ones that break. A new action also wants a
 *  `quoll.format` keybinding entry AND its title-string action list in
 *  package.json — neither is enforced by any type or test. */
export const FORMAT_ACTIONS = ["bold", "italic", "code", "strike", "link"] as const;
export type FormatAction = (typeof FORMAT_ACTIONS)[number];

/** Host→webview instruction to run an inline-formatting command on the
 *  active selection. Sent by the `quoll.format` command (bound to a
 *  keybinding scoped to the active Quoll editor) to the active panel's
 *  webview, which performs the actual CodeMirror transaction — no document
 *  mutation happens on the host side. */
export type FormatCommandMessage = Envelope & {
  type: "format-command";
  action: FormatAction;
};

const FORMAT_ACTION_SET: ReadonlySet<string> = new Set(FORMAT_ACTIONS);

export function buildFormatCommandMessage(action: FormatAction): FormatCommandMessage {
  return { protocol: PROTOCOL_VERSION, type: "format-command", action };
}

/** Host → webview: run the whole-document Format command. No payload; the
 *  webview computes the format edits and dispatches them as ONE `{ changes }`
 *  transaction (see runFormatDocument). Pure side channel — no host mutation. */
export type FormatDocumentMessage = Envelope & { type: "format-document" };

export function buildFormatDocumentMessage(): FormatDocumentMessage {
  return { protocol: PROTOCOL_VERSION, type: "format-document" };
}

/** Host → webview: the document is about to be saved — flush the debounced
 *  Edit and answer with `save-flush-done` once the host holds the bytes. A pure
 *  side channel (never enters the host-session reducer or write lock); the Edit
 *  itself rides the normal `edit` arm. `requestId` correlates the ack. */
export type SaveFlushMessage = Envelope & { type: "save-flush"; requestId: string };

export function buildSaveFlushMessage(requestId: string): SaveFlushMessage {
  return { protocol: PROTOCOL_VERSION, type: "save-flush", requestId };
}

export type PastePlainMessage = Envelope & { type: "paste-plain"; text: string };

export function buildPastePlainMessage(text: string): PastePlainMessage {
  return { protocol: PROTOCOL_VERSION, type: "paste-plain", text };
}

export type SwitchCommandMessage = Envelope & { type: "switch-command" };

export function buildSwitchCommandMessage(): SwitchCommandMessage {
  return { protocol: PROTOCOL_VERSION, type: "switch-command" };
}

export type SwitchAbortedMessage = Envelope & { type: "switch-aborted" };

export function buildSwitchAbortedMessage(): SwitchAbortedMessage {
  return { protocol: PROTOCOL_VERSION, type: "switch-aborted" };
}

/** Host → webview, to every page each few seconds: the host is there. The page
 *  answers by looking for text that a dead page left (`kept-text`), and pauses when
 *  no message comes for a while (host-pulse.ts). */
export type AliveMessage = Envelope & { type: "alive" };

export function buildAliveMessage(): AliveMessage {
  return { protocol: PROTOCOL_VERSION, type: "alive" };
}

/** Host → webview answer to `kept-text`. `ok` means every text is in an untitled
 *  document, so the page may remove the entry `id`. */
export type KeptTextDoneMessage = Envelope & { type: "kept-text-done"; id: string; ok: boolean };

export function buildKeptTextDoneMessage(id: string, ok: boolean): KeptTextDoneMessage {
  return { protocol: PROTOCOL_VERSION, type: "kept-text-done", id, ok };
}

/** One document's persisted view: primary selection, scroll anchor and folds.
 *  Positions are CodeMirror offsets (LF-internal UTF-16), never line numbers.
 *  `docLength` + `docHash` (`fnv1aChunks` over the LF text) are the integrity
 *  check: on a mismatch the webview drops folds and selection and only clamps
 *  the scroll anchor.
 *
 *  `scrollOffset` is the signed CSS-pixel distance (fractional allowed) from the
 *  top of the `scrollAnchor` line block to the viewport top; negative only while
 *  the viewport top is inside the editor's top inset (`.cm-content` padding),
 *  where `scrollAnchor` is 0.
 *
 *  `folds` may contain nested ranges (a folded child heading inside a folded
 *  parent keeps both in `foldedRanges`), so no ordering/overlap rule applies at
 *  the boundary. On a `docLength` + `docHash` match the webview replays the
 *  ranges as recorded after a bounds check, de-duplication and an outer-first
 *  sort (no syntax-tree validation); on a mismatch it drops them. */
export type ViewStateWire = {
  docLength: number;
  docHash: string;
  anchor: number;
  head: number;
  scrollAnchor: number;
  scrollOffset: number;
  folds: [number, number][];
};

/** Upper bound on `ViewStateWire.folds` (the webview caps its capture here). */
export const MAX_VIEW_STATE_FOLDS = 500;

/** Host→webview: the persisted view for this document, posted exactly once per
 *  `ready` (`state: null` when nothing is stored). A PURE SIDE CHANNEL — the
 *  webview holds it until its first Document has been applied, applies it once
 *  with a selection/effects-only dispatch and never posts an Edit for it. */
export type ViewStateRestoreMessage = Envelope & {
  type: "view-state-restore";
  state: ViewStateWire | null;
};

export function buildViewStateRestoreMessage(state: ViewStateWire | null): ViewStateRestoreMessage {
  return { protocol: PROTOCOL_VERSION, type: "view-state-restore", state };
}

export type HostToWebview =
  | DocumentMessage
  | ThemeMessage
  | ImageWriteResultMessage
  | DirectoryListingMessage
  | EditorConfigMessage
  | CaretApplyMessage
  | FormatCommandMessage
  | FormatDocumentMessage
  | SaveFlushMessage
  | PastePlainMessage
  | SwitchCommandMessage
  | SwitchAbortedMessage
  | AliveMessage
  | KeptTextDoneMessage
  | ViewStateRestoreMessage;

// ---------- Webview → Host ----------

/** Webview→host signal that the webview has mounted (`src/webview/shell.ts`
 *  posts this immediately after the host-message subscription is wired).
 *  The host (`quoll-editor-panel.ts`, `case "ready":`) replies by posting
 *  the current authoritative `DocumentMessage` — there is no separate
 *  revive path, and the reply carries no `reason` field (see
 *  `DocumentMessage` JSDoc above). The `ready` arm is the reliable
 *  fallback when the eager seed misses the webview listener registration. */
export type ReadyMessage = Envelope & {
  type: "ready";
};

/** Local user edit. `baseDocVersion` is the host-issued docVersion the webview
 *  was editing on top of when it produced the change. The host accepts iff
 *  baseDocVersion === lastAppliedDocVersion (exact match): older bases are
 *  stale (a newer document has already been applied) and newer bases are
 *  impossible (the webview never mints version numbers — only the host does).
 *  Mismatches are rejected and the webview is resynced via the next Document
 *  snapshot.
 *
 *  `content` is bounded by MAX_CONTENT_LENGTH at the validator boundary —
 *  this is the directional cap that protects the host from oversized
 *  webview-originated payloads.
 *
 *  `editId` identifies this Edit to the host. Minted by the webview, strictly
 *  increasing within one webview session, never reused (gaps are fine — a post
 *  that failed to send still consumed its id). The host echoes the highest id
 *  it has received on every Document (`DocumentMessage.settledEditId`), which
 *  is what lets the webview tell whether a Document was produced before or
 *  after the host judged a given Edit — within one webview session only; see
 *  `DocumentMessage.settledEditId` for the reload caveat. */
export type EditMessage = Envelope & {
  type: "edit";
  content: string;
  baseDocVersion: number;
  editId: number;
};

/** Webview→host request to open an external URL. The webview's click
 *  handler (link-handlers.ts) posts this after a local sanity check
 *  (decodeMarkdownDestination + isAllowedUrl); the host (QuollEditorPanel)
 *  RE-validates via isAllowedUrl before opening the URL — defense
 *  in depth so a malicious or buggy webview cannot bypass the URL gate.
 *
 *  `href` is the already-decoded URL string (post
 *  decodeMarkdownDestination) — NOT raw Markdown source bytes. The host
 *  passes it verbatim to `vscode.open` for local HTTP(S), preserving
 *  percent-encoding at the OS handoff. Mailto links and remote windows
 *  use `env.openExternal(buildExternalUri(href))`. */
export type OpenExternalMessage = Envelope & {
  type: "open-external";
  href: string;
};

/** Webview→host request to open a relative Markdown link destination.
 *  The webview posts an allowlisted, schemeless relative destination. The
 *  host owns `document.uri`, resolves the destination against the document's
 *  directory, and revalidates the URL, relative path, and workspace/doc-dir
 *  containment. It opens `.md` targets in Quoll with `vscode.openWith` and
 *  other existing regular files in VS Code's default editor with `vscode.open`.
 *
 *  `href` is the already-decoded destination (post
 *  `decodeMarkdownDestination`) — NOT raw Markdown source bytes. Bounded by
 *  `MAX_HREF_LENGTH` at the validator, symmetric with `open-external`. */
export type OpenLinkMessage = Envelope & {
  type: "open-link";
  href: string;
};

/** Webview → host: open a workspace-relative code reference in a plain VS Code
 *  text editor at an optional 1-based line[:col]. `path` is parsed and
 *  suffix-stripped but UNTRUSTED — the host re-validates it before opening.
 *  Sibling of OpenLinkMessage (.md → Quoll). Shape contract: `col` ⇒ `line`. */
export type OpenCodeReferenceMessage = Envelope & {
  type: "open-code-reference";
  path: string;
  line?: number;
  col?: number;
};

/** Webview→host request to materialise a pasted/dropped image to disk. `data`
 *  is base64 (no `data:` prefix); the host re-sniffs the decoded bytes and NEVER
 *  trusts a client-supplied type. `requestId` correlates the async
 *  `image-write-result`. Both fields are length-bounded at the validator. */
export type ImageWriteMessage = Envelope & {
  type: "image-write";
  requestId: string;
  data: string;
};

/** Decoded directory relative to the active document. Empty means its folder. */
export type ListDirectoryMessage = Envelope & {
  type: "list-directory";
  requestId: string;
  dir: string;
};

/** Webview→host ack of a `save-flush`: the pending Edit (if any) has settled in
 *  the host document, or the webview gave up waiting. Pure side channel. */
export type SaveFlushDoneMessage = Envelope & { type: "save-flush-done"; requestId: string };

export function buildSaveFlushDoneMessage(requestId: string): SaveFlushDoneMessage {
  return { protocol: PROTOCOL_VERSION, type: "save-flush-done", requestId };
}

/** What a page keeps of the text no host has confirmed. */
export type KeptText = {
  /** The document's path, for messages only: after a move it can name another file. */
  name: string;
  /** Empty when the text itself could not be stored. */
  texts: string[];
  /** False when the last typing before the page ended may be missing. */
  complete: boolean;
};

/** Webview→host: text of a page that ended before a host confirmed it. The host
 *  opens it as untitled documents and answers with `kept-text-done`. A pure side
 *  channel. `id` is the id of the page that left the text. */
export type KeptTextMessage = Envelope & { type: "kept-text"; id: string } & KeptText;

export function buildKeptTextMessage(id: string, kept: KeptText): KeptTextMessage {
  const { name, texts, complete } = kept;
  return { protocol: PROTOCOL_VERSION, type: "kept-text", id, name, texts, complete };
}

/** Webview→host, right after `ready` and at each change: can the page keep text that
 *  no host confirms? Should this host die, the next one closes the page's tab only if
 *  it can. A pure side channel. */
export type CanStoreMessage = Envelope & { type: "can-store"; value: boolean };

export function buildCanStoreMessage(value: boolean): CanStoreMessage {
  return { protocol: PROTOCOL_VERSION, type: "can-store", value };
}

/** Webview→host request to hand the current selection to Claude Code as an
 *  `@<file>#L<start>-<end>` reference. The host owns `document.uri`, so the
 *  webview sends only the selection geometry — never a path. `startLine` /
 *  `endLine` are 1-based and inclusive; when `hasSelection` is false they
 *  carry the caret's line (kept on the wire so the shape is uniform) and the
 *  host emits a whole-file `@<path>` reference, ignoring them. The host
 *  re-clamps both to the live document's line count before use. */
export type ContextHandoffMessage = Envelope & {
  type: "context-handoff";
  hasSelection: boolean;
  startLine: number;
  endLine: number;
};

/** Webview→host request to hand the current FILE to the Codex (openai.chatgpt)
 *  VS Code extension. Codex's only public document-taking command,
 *  `chatgpt.addFileToThread(uri)`, adds the WHOLE file (it exposes no public
 *  Uri+range command), so this message carries NO selection geometry — the host
 *  adds THIS document's uri whole. A DISTINCT type (not a `target` field on
 *  ContextHandoffMessage) follows the one-type-per-operation convention here,
 *  keeps the Claude context-handoff wire byte-identical, and fails closed on an
 *  unknown-type host. */
export type CodexContextHandoffMessage = Envelope & {
  type: "codex-context-handoff";
};

/** Webview→host request to reopen the current document in VS Code's built-in
 *  text editor — the top-right "Open in text editor" button and the Quoll→text
 *  half of the editor toggle. Envelope-only: the host owns `document.uri` and
 *  reopens its OWN document, so no path/geometry crosses the wire (like
 *  `codex-context-handoff`). A PURE SIDE CHANNEL — it never enters the
 *  host-session reducer or the write-lock and mutates no document. The host
 *  re-applies the caret it already tracks to the reopened text editor. */
export type SwitchToTextMessage = Envelope & {
  type: "switch-to-text";
};

/** Single construction point for the `switch-to-text` envelope, shared by the
 *  webview button + the CM chord command and pinned against `isWebviewToHost`
 *  by test/shared/protocol.test.ts. */
export function buildSwitchToTextMessage(): SwitchToTextMessage {
  return { protocol: PROTOCOL_VERSION, type: "switch-to-text" };
}

/** Webview→host request to persist an editor-surface preset. The host
 *  re-validates key+value (isPrefValue) then writes global config. A PURE SIDE
 *  CHANNEL — never enters the reducer/write-lock (like open-external). NEVER
 *  trust the webview key/value. The write fires onDidChangeConfiguration → the
 *  host re-pushes editor-config → every webview applies (host = single source of
 *  truth; the UI reflects the pushed state, not an optimistic local write). */
export type UpdateConfigMessage = Envelope & {
  type: "update-config";
  key: EditorPrefKey;
  value: string;
};

/** Webview→host request to reset the 4 presets — the settings popover's "Reset to
 *  defaults" button. Envelope-only: the host decides which settings, which
 *  defaults and which scope, so nothing on the wire can widen the reset. A PURE
 *  SIDE CHANNEL, reflected back through `editor-config` like `update-config`. */
export type ResetConfigMessage = Envelope & {
  type: "reset-config";
};

/** Webview→host one-shot caret report. Posted whenever the CodeMirror
 *  selection changes while Quoll is the active editor, so the host always
 *  holds the latest caret for the Quoll→text-editor handoff. 0-based
 *  `{line, character}` (VS Code `Position` convention — line 0 is the first
 *  line). A PURE SIDE CHANNEL: the host stores it in a per-panel
 *  `lastKnownCaret` and NEVER feeds it into the host-session reducer or the
 *  write-lock (like `context-handoff` / `lint-diagnostics`). Coordinates are
 *  bounded by `MAX_LINT_COORDINATE` at the boundary and re-clamped to the
 *  live document before the host applies them. No debounce — the message is
 *  tiny and the host only keeps the most recent value.
 *
 *  `selectedChars` is the character count (UTF-16 code units, matching the
 *  caret's character semantics) of the PRIMARY selection — `range.to -
 *  range.from`, 0 when the selection is collapsed. The host appends it to the
 *  status-bar caret readout (`… (N selected)`); it never positions anything, so
 *  the Quoll→text caret handoff ignores it. Bounded by `MAX_LINT_COORDINATE`
 *  at the boundary like the coordinates (any real selection is far smaller —
 *  it cannot exceed the open document's length, which itself has no wire-level
 *  cap: host→webview `DocumentMessage.content` is deliberately uncapped, and
 *  `MAX_CONTENT_LENGTH` bounds only webview→host edits/saves). */
export type CaretReportMessage = Envelope & {
  type: "caret-report";
  line: number;
  character: number;
  selectedChars: number;
};

/** One advisory lint finding on the wire, as a 0-based line/character range
 *  (VS Code `Position` convention) — NOT an absolute offset. The webview owns
 *  the only document parse (CodeMirror, LF-internal) and converts its offsets
 *  via `doc.lineAt()` before sending; the host builds a `vscode.Range` from
 *  these coordinates directly. Line/character is deliberate over offsets:
 *    - EOL-invariant: CodeMirror is LF-internal but the host `TextDocument` may
 *      be CRLF, so an absolute offset would diverge by one per preceding line.
 *      Line/character is identical under both.
 *    - Host-document-independent: the host reproduces the webview's intended
 *      range without re-deriving it from its (possibly transiently-stale) copy
 *      of the text, so a mid-edit set self-heals once the document converges.
 *  The reserved `fix` field of the webview's `LintDiagnostic` is intentionally
 *  NOT carried: autofix is applied locally in the webview (`Mod-.` via
 *  `cm/lint/apply-fix.ts`) and requires no host round-trip. `severity` is advisory only — "error"
 *  is structurally impossible here. Lint never blocks storage; render/open
 *  sinks validate independently. */
export type LintDiagnosticWire = {
  startLine: number;
  startCharacter: number;
  endLine: number;
  endCharacter: number;
  severity: "warning" | "info";
  code: string;
  // Bounded to MAX_LINT_MESSAGE_LENGTH. Enforced twice: `toWireDiagnostics`
  // (webview producer, cm/lint/extension.ts) truncates before this type is
  // constructed, and `isLintDiagnosticWire` (below) re-checks at the host
  // boundary — TS structural typing does not itself prevent a future producer
  // from skipping the truncation, so both runtime checks must stay in sync.
  // MUST also be nonempty: `isLintDiagnosticWire` rejects "" (VS Code's
  // `new Diagnostic` throws on an empty message), which drops the WHOLE batch.
  // Truncation only shortens, so a producer must not post "" in the first
  // place. An
  // empty `diagnostics` array stays valid — it is the clear signal.
  message: string;
};

/** Webview→host mirror of the editor's current advisory lint set, for the
 *  Problems panel. A pure side channel: the host publishes it into a
 *  `DiagnosticCollection` and never feeds it into the host-session reducer (no
 *  write lock, no document mutation) — like `image-write` / `context-handoff`.
 *  Sent on every debounced recompute AND on initial mount; an empty array is
 *  the explicit "no findings / cleared" signal. The webview is the single
 *  source of truth — the host does NOT re-lint. */
export type LintDiagnosticsMessage = Envelope & {
  type: "lint-diagnostics";
  diagnostics: readonly LintDiagnosticWire[];
};

/** Webview→host: the document's current view (debounced; also posted once right
 *  after a restore is applied). A PURE SIDE CHANNEL — the host stores it in
 *  `workspaceState` keyed by document URI and never feeds it into the
 *  host-session reducer or the write lock. Two panels on one URI share the key:
 *  last writer wins. */
export type ViewStateSaveMessage = Envelope & {
  type: "view-state-save";
  state: ViewStateWire;
};

export type WebviewToHost =
  | ReadyMessage
  | EditMessage
  | OpenExternalMessage
  | OpenLinkMessage
  | OpenCodeReferenceMessage
  | ImageWriteMessage
  | ListDirectoryMessage
  | SaveFlushDoneMessage
  | KeptTextMessage
  | CanStoreMessage
  | ContextHandoffMessage
  | CodexContextHandoffMessage
  | SwitchToTextMessage
  | UpdateConfigMessage
  | ResetConfigMessage
  | LintDiagnosticsMessage
  | CaretReportMessage
  | ViewStateSaveMessage;

// ---------- Validators (boundary checks) ----------

function isEnvelopeWithType(value: unknown): value is { protocol: unknown; type: unknown } {
  return typeof value === "object" && value !== null && "protocol" in value && "type" in value;
}

function isProtocolMatch(value: { protocol: unknown }): boolean {
  return value.protocol === PROTOCOL_VERSION;
}

function isDirectoryEntry(value: unknown): value is DirectoryEntry {
  return (
    typeof value === "object" &&
    value !== null &&
    "name" in value &&
    typeof value.name === "string" &&
    value.name.length > 0 &&
    value.name.length <= MAX_HREF_LENGTH &&
    "kind" in value &&
    (value.kind === "file" || value.kind === "directory")
  );
}

function isRequestId(value: unknown): value is string {
  return typeof value === "string" && value.length <= MAX_REQUEST_ID_LENGTH;
}

function isKeptTexts(value: unknown): value is string[] {
  if (!Array.isArray(value) || value.length > MAX_KEPT_TEXTS) {
    return false;
  }
  // Array.from turns holes into undefined, so .every sees them.
  const texts: unknown[] = Array.from(value);
  return (
    texts.every((text): text is string => typeof text === "string" && text !== "") &&
    new Set(texts).size === texts.length &&
    texts.reduce((length, text) => length + text.length, 0) <= MAX_KEPT_LENGTH
  );
}

function isValidDocVersion(value: unknown): value is number {
  // Safe integer + non-negative. Reject fractional versions (which would
  // make equality checks surprising) and values beyond 2^53 (which would
  // stop advancing correctly under TextDocument.version increments).
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isValidLineNumber(value: unknown): value is number {
  // 1-based, positive, safe integer, capped. Mirrors isValidDocVersion's
  // posture but with a 1 floor (line 0 does not exist) and an explicit cap.
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 1 &&
    value <= MAX_LINE_NUMBER
  );
}

function isCaretCoordinate(value: unknown): value is number {
  // 0-based, non-negative, safe integer, capped — VS Code Position semantics.
  // Reuses MAX_LINT_COORDINATE: both are 0-based line/character caps. The host
  // and webview re-clamp to the live document; this is the boundary bound only.
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= MAX_LINT_COORDINATE
  );
}

function isSelectionCharCount(value: unknown): value is number {
  // A primary-selection character count: 0-based (0 = collapsed), non-negative,
  // safe integer, capped. Numerically identical to isCaretCoordinate but named
  // for its distinct meaning (a length, not a coordinate). Reuses
  // MAX_LINT_COORDINATE — any real selection is bounded by the document itself.
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= MAX_LINT_COORDINATE
  );
}

function isUnboundedContent(value: unknown): value is string {
  // Host→webview: trust the host to send whatever VS Code's TextDocument
  // contains. Capping here would silently drop the seed for oversized files.
  return typeof value === "string";
}

/** One component (epoch OR generation) of the Document's identity pair, and
 *  `settledEditId`: a non-negative safe integer. `externalEpoch` starts at 0
 *  and only advances; `epochGeneration` is a counter-salted timestamp (always
 *  positive); `settledEditId` is 0 until the first Edit arrives. All are
 *  bounded by the safe-integer ceiling for the same reason `docVersion` is —
 *  values beyond 2^53 stop incrementing/comparing reliably. */
function isEpochComponent(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** A webview-minted Edit id: a positive safe integer (ids start at 1; 0 is the
 *  host's "no Edit received yet" value on `DocumentMessage.settledEditId`). */
function isEditId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

function isBoundedContent(value: unknown): value is string {
  // Webview→host: cap to bound oversized payloads from a user-controlled
  // surface. The exact boundary is asserted in test/shared/protocol.test.ts.
  return typeof value === "string" && value.length <= MAX_CONTENT_LENGTH;
}

function isViewStateInteger(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= MAX_LINT_COORDINATE
  );
}

const VIEW_STATE_HASH = /^[0-9a-f]{8}$/;

/** Boundary check for a stored or wire view state. Integer fields reuse the
 *  coordinate bound; `scrollOffset` is any finite number within it (signed,
 *  fractional). Each fold is a `[from, to]` pair with `from < to <= docLength`;
 *  nested and unordered folds are legal (the webview planner bounds-checks,
 *  de-duplicates and sorts them before replaying them on a document match). Also used by the host store to re-validate what it
 *  reads back from `workspaceState`. */
export function isViewStateWire(value: unknown): value is ViewStateWire {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const v = value as Record<string, unknown>;
  if (
    !isViewStateInteger(v.docLength) ||
    !isViewStateInteger(v.anchor) ||
    !isViewStateInteger(v.head) ||
    !isViewStateInteger(v.scrollAnchor)
  ) {
    return false;
  }
  const docLength = v.docLength;
  if (v.anchor > docLength || v.head > docLength || v.scrollAnchor > docLength) {
    return false;
  }
  if (
    typeof v.scrollOffset !== "number" ||
    !Number.isFinite(v.scrollOffset) ||
    Math.abs(v.scrollOffset) > MAX_LINT_COORDINATE
  ) {
    return false;
  }
  if (typeof v.docHash !== "string" || !VIEW_STATE_HASH.test(v.docHash)) {
    return false;
  }
  if (!Array.isArray(v.folds) || v.folds.length > MAX_VIEW_STATE_FOLDS) {
    return false;
  }
  // Array.from materialises sparse-array holes as undefined so .every rejects them.
  return Array.from(v.folds as unknown[]).every(
    (fold) =>
      Array.isArray(fold) &&
      fold.length === 2 &&
      isViewStateInteger(fold[0]) &&
      isViewStateInteger(fold[1]) &&
      fold[0] < fold[1] &&
      fold[1] <= docLength
  );
}

export function isHostToWebview(value: unknown): value is HostToWebview {
  if (!isEnvelopeWithType(value) || !isProtocolMatch(value)) {
    return false;
  }
  const v = value as Record<string, unknown>;
  switch (v.type) {
    case "document":
      return (
        isUnboundedContent(v.content) &&
        isValidDocVersion(v.docVersion) &&
        isThemeKind(v.themeKind) &&
        typeof v.canWrite === "boolean" &&
        isDocumentEol(v.eol) &&
        isEpochComponent(v.externalEpoch) &&
        isEpochComponent(v.epochGeneration) &&
        isEpochComponent(v.settledEditId)
      );
    case "theme":
      return isThemeKind(v.themeKind);
    case "image-write-result":
      // Discriminate on `ok`: a success MUST carry a string path; a failure
      // MUST NOT carry one. Distrust the peer even though the host builder is
      // already discriminated — an incoherent `{ok:true}` (no path) or
      // `{ok:false, relativePath:…}` is rejected at the boundary.
      if (typeof v.requestId !== "string" || typeof v.ok !== "boolean") {
        return false;
      }
      return v.ok ? typeof v.relativePath === "string" : v.relativePath === undefined;
    case "directory-listing":
      return (
        typeof v.requestId === "string" &&
        v.requestId.length <= MAX_REQUEST_ID_LENGTH &&
        (v.entries === null ||
          (Array.isArray(v.entries) &&
            v.entries.length <= MAX_DIRECTORY_ENTRIES &&
            Array.from(v.entries).every(isDirectoryEntry)))
      );
    case "save-flush":
      return isRequestId(v.requestId);
    case "editor-config":
      return (
        typeof v.lintGutter === "boolean" &&
        typeof v.proseLint === "boolean" &&
        typeof v.spellcheck === "boolean" &&
        isPrefValue("quoll.editor.fontFamily", v.fontFamily) &&
        isPrefValue("quoll.editor.fontSize", v.fontSize) &&
        isPrefValue("quoll.editor.lineHeight", v.lineHeight) &&
        isPrefValue("quoll.editor.contentWidth", v.contentWidth)
      );
    case "caret-apply":
      return isCaretCoordinate(v.line) && isCaretCoordinate(v.character);
    case "format-command":
      return typeof v.action === "string" && FORMAT_ACTION_SET.has(v.action);
    case "paste-plain":
      return typeof v.text === "string";
    case "format-document":
      return true; // no payload beyond the validated envelope/protocol
    case "switch-command":
    case "switch-aborted":
    case "alive":
      return Object.keys(v).every((key) => key === "protocol" || key === "type");
    case "kept-text-done":
      return isRequestId(v.id) && typeof v.ok === "boolean";
    case "view-state-restore":
      return v.state === null || isViewStateWire(v.state);
    default:
      return false;
  }
}

function isLintDiagnosticWire(value: unknown): value is LintDiagnosticWire {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const d = value as Record<string, unknown>;
  const isCoord = (n: unknown): n is number =>
    typeof n === "number" && Number.isSafeInteger(n) && n >= 0 && n <= MAX_LINT_COORDINATE;
  if (
    !isCoord(d.startLine) ||
    !isCoord(d.startCharacter) ||
    !isCoord(d.endLine) ||
    !isCoord(d.endCharacter)
  ) {
    return false;
  }
  // Reject an inverted range (start strictly after end). vscode.Range would
  // silently normalise it, but rejecting at the boundary keeps a forged/buggy
  // webview from injecting nonsense diagnostics. Defense-in-depth — the
  // first-party engine never produces one.
  if (
    (d.startLine as number) > (d.endLine as number) ||
    ((d.startLine as number) === (d.endLine as number) &&
      (d.startCharacter as number) > (d.endCharacter as number))
  ) {
    return false;
  }
  return (
    (d.severity === "warning" || d.severity === "info") &&
    typeof d.code === "string" &&
    d.code.length <= MAX_LINT_CODE_LENGTH &&
    typeof d.message === "string" &&
    // vscode.Diagnostic throws on an empty message, which would abort the
    // whole Problems update in the host (conversion runs before the mirror).
    d.message.length > 0 &&
    d.message.length <= MAX_LINT_MESSAGE_LENGTH
  );
}

export function isWebviewToHost(value: unknown): value is WebviewToHost {
  if (!isEnvelopeWithType(value) || !isProtocolMatch(value)) {
    return false;
  }
  const v = value as Record<string, unknown>;
  switch (v.type) {
    case "ready":
      return true;
    case "edit":
      return (
        isBoundedContent(v.content) && isValidDocVersion(v.baseDocVersion) && isEditId(v.editId)
      );
    case "open-external":
      return typeof v.href === "string" && v.href.length <= MAX_HREF_LENGTH;
    case "open-link":
      // Same shape + bound as open-external: an already-decoded destination
      // string capped at MAX_HREF_LENGTH. The host re-derives everything else
      // (scheme, extension, containment) from this string — it is not trusted.
      return typeof v.href === "string" && v.href.length <= MAX_HREF_LENGTH;
    case "open-code-reference": {
      const numOk = (x: unknown): boolean =>
        x === undefined ||
        (typeof x === "number" && Number.isInteger(x) && x >= 1 && x <= MAX_CODE_REFERENCE_LINE);
      const shapeOk = v.col === undefined || v.line !== undefined; // col ⇒ line
      return (
        typeof v.path === "string" &&
        v.path.length <= MAX_HREF_LENGTH &&
        numOk(v.line) &&
        numOk(v.col) &&
        shapeOk
      );
    }
    case "image-write":
      return (
        typeof v.requestId === "string" &&
        v.requestId.length <= MAX_REQUEST_ID_LENGTH &&
        typeof v.data === "string" &&
        v.data.length <= MAX_IMAGE_DATA_LENGTH
      );
    case "list-directory":
      return (
        typeof v.requestId === "string" &&
        v.requestId.length <= MAX_REQUEST_ID_LENGTH &&
        typeof v.dir === "string" &&
        v.dir.length <= MAX_HREF_LENGTH
      );
    case "save-flush-done":
      return isRequestId(v.requestId);
    case "kept-text":
      return (
        isRequestId(v.id) &&
        typeof v.name === "string" &&
        v.name.length <= MAX_HREF_LENGTH &&
        isKeptTexts(v.texts) &&
        typeof v.complete === "boolean"
      );
    case "can-store":
      return typeof v.value === "boolean";
    case "context-handoff":
      return (
        typeof v.hasSelection === "boolean" &&
        isValidLineNumber(v.startLine) &&
        isValidLineNumber(v.endLine)
      );
    case "codex-context-handoff":
      return true;
    case "lint-diagnostics":
      return (
        Array.isArray(v.diagnostics) &&
        v.diagnostics.length <= MAX_LINT_DIAGNOSTICS &&
        // Array.from materialises sparse-array holes as undefined so .every actually rejects them — bare .every skips holes.
        Array.from(v.diagnostics).every(isLintDiagnosticWire)
      );
    case "caret-report":
      return (
        isCaretCoordinate(v.line) &&
        isCaretCoordinate(v.character) &&
        isSelectionCharCount(v.selectedChars)
      );
    case "switch-to-text":
      return true;
    case "update-config":
      return typeof v.key === "string" && isPrefValue(v.key, v.value);
    case "reset-config":
      return true;
    case "view-state-save":
      return isViewStateWire(v.state);
    default:
      return false;
  }
}
