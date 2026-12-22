import { describe, expect, it, vi } from "vitest";
import { EndOfLine, type TextDocument } from "vscode";

import {
  buildDocumentMessageFromDocument,
  canonicalDocumentText,
  canonicalizeText,
  documentEolOf,
} from "../../../src/extension/session/document-canonical.js";
import { decideEdit } from "../../../src/extension/session/edit-decision.js";

function fakeDoc(eol: EndOfLine, text: string): Pick<TextDocument, "eol" | "getText"> {
  return { eol, getText: () => text } as Pick<TextDocument, "eol" | "getText">;
}

describe("canonicalDocumentText", () => {
  it("normalizes mixed CRLF+LF to the document's CRLF eol", () => {
    expect(canonicalDocumentText(fakeDoc(EndOfLine.CRLF, "a\r\nb\nc"))).toBe("a\r\nb\r\nc");
  });
  it("normalizes mixed CRLF+LF to the document's LF eol", () => {
    expect(canonicalDocumentText(fakeDoc(EndOfLine.LF, "a\r\nb\nc"))).toBe("a\nb\nc");
  });
  it("normalizes CR-only to the document's CRLF eol", () => {
    expect(canonicalDocumentText(fakeDoc(EndOfLine.CRLF, "a\rb\rc"))).toBe("a\r\nb\r\nc");
  });
  it("normalizes CR-only to the document's LF eol", () => {
    expect(canonicalDocumentText(fakeDoc(EndOfLine.LF, "a\rb\rc"))).toBe("a\nb\nc");
  });
  it("is a no-op for already-uniform CRLF (eol=CRLF) and LF (eol=LF)", () => {
    expect(canonicalDocumentText(fakeDoc(EndOfLine.CRLF, "a\r\nb\r\nc"))).toBe("a\r\nb\r\nc");
    expect(canonicalDocumentText(fakeDoc(EndOfLine.LF, "a\nb\nc"))).toBe("a\nb\nc");
  });
  it("preserves a trailing separator (no off-by-one drop)", () => {
    expect(canonicalDocumentText(fakeDoc(EndOfLine.CRLF, "a\nb\n"))).toBe("a\r\nb\r\n");
  });
});

describe("buildDocumentMessageFromDocument", () => {
  it("normalizes a mixed-EOL document's content to its eol (pins the wiring, not just the helper)", () => {
    const msg = buildDocumentMessageFromDocument(fakeDoc(EndOfLine.CRLF, "a\r\nb\nc"), {
      docVersion: 3,
      themeKind: "light",
      canWrite: true,
      externalEpoch: 2,
      epochGeneration: 99,
      settledEditId: 7,
    });
    expect(msg.content).toBe("a\r\nb\r\nc");
    expect(msg.eol).toBe("\r\n");
    expect(msg.docVersion).toBe(3);
    expect(msg.externalEpoch).toBe(2);
    expect(msg.epochGeneration).toBe(99);
    expect(msg.settledEditId).toBe(7);
    expect(Object.keys(msg).sort()).toEqual([
      "canWrite",
      "content",
      "docVersion",
      "eol",
      "epochGeneration",
      "externalEpoch",
      "protocol",
      "settledEditId",
      "themeKind",
      "type",
    ]);
  });
});

describe("decideEdit + canonicalDocumentText wiring", () => {
  const base = { baseIsCurrent: true, canWrite: true };

  it("returns no-op when the inbound content matches the canonicalized document (verdict only — the canonicalisation itself is pinned in test/extension/document-write)", () => {
    // getText() is MIXED; the webview echoes the CANONICAL form → no-op.
    // (Since decideEdit's no-op check became EOL-insensitive, a raw getText()
    // here would ALSO read as no-op — this pins the verdict, no longer the
    // canonicalisation; the canonical form still matters for the executor's
    // byte-level snapshots, pinned in test/extension/document-write.)
    const doc = fakeDoc(EndOfLine.CRLF, "a\r\nb\nc");
    const verdict = decideEdit({
      ...base,
      content: "a\r\nb\r\nc",
      currentContent: canonicalDocumentText(doc),
    });
    expect(verdict.kind).toBe("no-op");
  });

  it("returns accept for a genuine edit (content differs from the canonical document)", () => {
    const doc = fakeDoc(EndOfLine.CRLF, "a\r\nb\nc");
    const verdict = decideEdit({
      ...base,
      content: "a\r\nCHANGED\r\nc",
      currentContent: canonicalDocumentText(doc),
    });
    expect(verdict.kind).toBe("accept");
  });
});

describe("documentEolOf / buildDocumentMessageFromDocument eol", () => {
  const metadata = {
    docVersion: 1,
    themeKind: "light" as const,
    canWrite: true,
    externalEpoch: 0,
    epochGeneration: 1,
    settledEditId: 0,
  };

  it("maps EndOfLine to the wire separator", () => {
    expect(documentEolOf(EndOfLine.CRLF)).toBe("\r\n");
    expect(documentEolOf(EndOfLine.LF)).toBe("\n");
  });

  it("emits the document's eol even when the content has no line break", () => {
    // The case inference could never get right: a no-newline CRLF document
    // carries no evidence of its EOL in its bytes. The wire eol comes from
    // TextDocument.eol, not from the content.
    expect(buildDocumentMessageFromDocument(fakeDoc(EndOfLine.CRLF, "a"), metadata).eol).toBe(
      "\r\n"
    );
    expect(buildDocumentMessageFromDocument(fakeDoc(EndOfLine.LF, "a"), metadata).eol).toBe("\n");
  });
});

// PERF-03: `canonicalizeText` returns its input untouched when the target is LF
// and the input holds no `\r` (the fold would be the identity). The output must
// equal the pre-fast-path implementation for every input and BOTH targets — a
// fast path keyed on the INPUT alone would leave an LF input un-converted for a
// CRLF document — and the fold must not run on the LF/LF path.
describe("canonicalizeText — LF fast path", () => {
  /** The implementation before the fast path, verbatim: the oracle. */
  const oracle = (text: string, eol: EndOfLine): string =>
    text.replace(/\r\n|\r|\n/g, eol === EndOfLine.CRLF ? "\r\n" : "\n");

  // mulberry32: deterministic seeded PRNG (no Math.random; reproducible CI).
  const rng = (seed: number) => () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const TOKENS = ["a", "b", " ", "\n", "\r\n", "\r"];

  it("matches the pre-fast-path implementation on LF / CRLF / lone CR / mixed text, both targets", () => {
    const r = rng(0xe01);
    let lfOnly = 0;
    for (let i = 0; i < 5000; i++) {
      const len = Math.floor(r() * 12);
      let text = "";
      for (let j = 0; j < len; j++) {
        // Half the samples draw from LF-only tokens, so the fast path is hit often.
        const pool = i % 2 === 0 ? TOKENS.slice(0, 4) : TOKENS;
        text += pool[Math.floor(r() * pool.length)];
      }
      if (!text.includes("\r")) {
        lfOnly++;
      }
      for (const eol of [EndOfLine.LF, EndOfLine.CRLF]) {
        expect(canonicalizeText(text, eol), JSON.stringify([text, eol])).toBe(oracle(text, eol));
      }
    }
    expect(lfOnly).toBeGreaterThan(2000);
    expect(lfOnly).toBeLessThan(5000);
  });

  it("does not run the EOL fold for LF text under an LF target", () => {
    const replace = vi.spyOn(String.prototype, "replace");
    try {
      expect(canonicalizeText("a\nb\nc\n", EndOfLine.LF)).toBe("a\nb\nc\n");
      expect(canonicalDocumentText(fakeDoc(EndOfLine.LF, "a\nb"))).toBe("a\nb");
      expect(replace).not.toHaveBeenCalled();
      // Control: a CRLF target still folds LF text — the spy can see the fold.
      expect(canonicalizeText("a\nb", EndOfLine.CRLF)).toBe("a\r\nb");
      expect(replace).toHaveBeenCalled();
    } finally {
      replace.mockRestore();
    }
  });
});
