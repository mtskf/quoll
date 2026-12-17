// Pure helpers for the panel's outbound surface.
//
// Why extracted from QuollEditorPanel:
//   - buildDocumentMessage: single construction point for the final-
//     shape Document. The test pins the key set with Object.keys so
//     any future re-introduction of `reason` on the emitter side fails
//     CI before it reaches the wire.
//   - buildThemeMessage: removes the protocol literal from the panel so
//     the panel never holds wire-format constants directly.

import {
  type CaretApplyMessage,
  type ContentWidthPref,
  type DirectoryEntry,
  type DirectoryListingMessage,
  type DocumentEol,
  type DocumentMessage,
  type EditorConfigMessage,
  type FontFamilyPref,
  type FontSizePref,
  type ImageWriteResultMessage,
  type LineHeightPref,
  PROTOCOL_VERSION,
  type ThemeKind,
  type ThemeMessage,
} from "../../shared/protocol.js";

export type EditorPrefs = {
  fontFamily: FontFamilyPref;
  fontSize: FontSizePref;
  lineHeight: LineHeightPref;
  contentWidth: ContentWidthPref;
};

export type BuildDocumentMessageInput = {
  content: string;
  // The document's line separator (`TextDocument.eol`). Required: the webview
  // never infers it from `content` — see the `DocumentMessage` doc block.
  eol: DocumentEol;
  docVersion: number;
  themeKind: ThemeKind;
  canWrite: boolean;
  // The Document identity pair (S3a) — both required on the wire (see the
  // `DocumentMessage` doc block in protocol.ts).
  externalEpoch: number;
  epochGeneration: number;
  // Highest Edit id the host has received — see `DocumentMessage`.
  settledEditId: number;
};

/** Construct the final-shape Document message. No `reason` field — the
 *  property is deliberately absent so a future re-introduction shows up
 *  as a TS error at every call site rather than as a silently-accepted
 *  extra field, and the Object.keys assertion in the unit test catches
 *  it before it reaches the wire. Always emits `externalEpoch` +
 *  `epochGeneration` — the key-set test pins their presence. */
export function buildDocumentMessage(input: BuildDocumentMessageInput): DocumentMessage {
  return {
    protocol: PROTOCOL_VERSION,
    type: "document",
    content: input.content,
    docVersion: input.docVersion,
    themeKind: input.themeKind,
    canWrite: input.canWrite,
    eol: input.eol,
    externalEpoch: input.externalEpoch,
    epochGeneration: input.epochGeneration,
    settledEditId: input.settledEditId,
  };
}

/** Construct a Theme message. Centralised so the panel does not hold the
 *  PROTOCOL_VERSION literal directly. */
export function buildThemeMessage(themeKind: ThemeKind): ThemeMessage {
  return {
    protocol: PROTOCOL_VERSION,
    type: "theme",
    themeKind,
  };
}

/** Build an image-write-result. `relativePath === null` ⇒ rejected/failed
 *  (ok:false, no path); a string ⇒ success carrying the document-relative
 *  markdown destination. */
export function buildImageWriteResultMessage(
  requestId: string,
  relativePath: string | null
): ImageWriteResultMessage {
  return relativePath === null
    ? { protocol: PROTOCOL_VERSION, type: "image-write-result", requestId, ok: false }
    : { protocol: PROTOCOL_VERSION, type: "image-write-result", requestId, ok: true, relativePath };
}

export function buildDirectoryListingMessage(
  requestId: string,
  entries: DirectoryEntry[] | null
): DirectoryListingMessage {
  return { protocol: PROTOCOL_VERSION, type: "directory-listing", requestId, entries };
}

/** Construct an EditorConfig message carrying the current editor-surface
 *  preferences. Pushed at seed time and on workspace.onDidChangeConfiguration.
 *  Kept separate from DocumentMessage so a settings change does not force a
 *  full document reseed. */
export function buildEditorConfigMessage(
  lintGutter: boolean,
  proseLint: boolean,
  spellcheck: boolean,
  prefs: EditorPrefs
): EditorConfigMessage {
  return {
    protocol: PROTOCOL_VERSION,
    type: "editor-config",
    lintGutter,
    proseLint,
    spellcheck,
    fontFamily: prefs.fontFamily,
    fontSize: prefs.fontSize,
    lineHeight: prefs.lineHeight,
    contentWidth: prefs.contentWidth,
  };
}

/** Construct a CaretApply message carrying a 0-based caret. Pushed on the
 *  panel's active edge after a text-editor handoff (and on `ready` for a switch
 *  caret) so the caret the user left in the text editor lands in Quoll. Centralised here so the panel does not hold the PROTOCOL_VERSION
 *  literal directly (same posture as buildThemeMessage / buildEditorConfigMessage). */
export function buildCaretApplyMessage(caret: {
  line: number;
  character: number;
}): CaretApplyMessage {
  return {
    protocol: PROTOCOL_VERSION,
    type: "caret-apply",
    line: caret.line,
    character: caret.character,
  };
}
