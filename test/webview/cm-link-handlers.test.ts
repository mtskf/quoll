// @vitest-environment happy-dom
import { defaultKeymap } from "@codemirror/commands";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { syntaxTree } from "@codemirror/language";
import {
  EditorSelection,
  EditorState,
  type EditorStateConfig,
  Prec,
  type Transaction,
} from "@codemirror/state";
import { type EditorView, keymap, runScopeHandlers } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import { describe, expect, it, vi } from "vitest";

import { PROTOCOL_VERSION, type WebviewToHost } from "../../src/shared/protocol.js";
import { quollCodeRefKeymap } from "../../src/webview/cm/code-ref/code-ref-handlers.js";
import {
  handleLinkMouseDown,
  type LinkOpenHost,
  openLinkAtCaretCommand,
  quollLinkClickHandler,
  quollLinkKeymap,
  tryOpenLinkAt,
} from "../../src/webview/cm/link-handlers.js";
import { settledState } from "./helpers/settled-state.js";
import { settledMount } from "./helpers/settled-view.js";

// ---- tryOpenLinkAt (Task 7) ----

// Settled: tryOpenLinkAt reads `syntaxTree(state)` (link-handlers.ts) — the language
// field's SNAPSHOT, which a freshly-created state leaves truncated whenever the bounded
// init parse runs out of budget. An unsettled fixture makes a real Link read as plain text
// under CPU load.
//
// `selection` is typed as EditorStateConfig["selection"] rather than a number so the
// multi-cursor fixture below can pass an EditorSelection; a present-but-undefined key
// takes EditorState.create's own `!config.selection` default branch (cursor 0), the same
// as an absent one.
function stateOf(doc: string, selection?: EditorStateConfig["selection"]): EditorState {
  return settledState(
    EditorState.create({
      doc,
      selection,
      extensions: [
        markdown({ base: markdownLanguage }),
        // Load-bearing for the multi-cursor fixture below: EditorState.create ends in
        // `selection.asSingle()` — and every transaction, `settledState`'s empty update
        // included, re-collapses the same way — unless this facet is set. Without it that
        // fixture would silently degrade to a single cursor. A no-op for every other
        // (single-range) call site here.
        EditorState.allowMultipleSelections.of(true),
      ],
    })
  );
}

function posOf(doc: string, marker: string): number {
  const i = doc.indexOf(marker);
  if (i < 0) {
    throw new Error(`marker not in doc: ${marker}`);
  }
  return i;
}

/** Fragment scroll sink for the non-fragment cases: asserts by exploding, so a
 *  test that unexpectedly takes the fragment arm fails loudly instead of
 *  quietly passing. */
const noScroll = () => {
  throw new Error("unexpected in-document scroll");
};

describe("tryOpenLinkAt — safe URLs", () => {
  it("posts open-external for an https Link on hover position", () => {
    const doc = "see [link](https://example.com) end";
    const state = stateOf(doc);
    const posted: Array<{ type: string; href?: string }> = [];
    const host = { postMessage: (m: { type: string; href?: string }) => posted.push(m) };
    // Position on the inline content `link` (between `[` and `]`).
    const pos = posOf(doc, "link") + 1;
    const handled = tryOpenLinkAt(state, pos, host, noScroll);
    expect(handled).toBe(true);
    expect(posted).toEqual([
      { protocol: PROTOCOL_VERSION, type: "open-external", href: "https://example.com" },
    ]);
  });

  // Test-fixture convention: EditorState.create's default selection is
  // `{anchor: 0, head: 0}`. tryOpenLinkAt's revealed-link guard returns
  // false when the selection intersects the Link node — boundary-inclusive,
  // so caret-at-pos-0 INTERSECTS a Link node starting at pos 0. Every
  // safe-URL test below prefixes the doc with `"see "` (4 chars) so the
  // Link starts at pos ≥ 4 and the default caret-at-0 stays OUTSIDE.
  // Without the prefix, all "should post" assertions would fail
  // vacuously (return false from the revealed-link guard, never reaching
  // the URL gate).
  it("posts open-external for an http Link", () => {
    const doc = "see [t](http://x)";
    const state = stateOf(doc);
    const posted: Array<{ type: string; href?: string }> = [];
    const host = { postMessage: (m: { type: string; href?: string }) => posted.push(m) };
    expect(tryOpenLinkAt(state, posOf(doc, "[t]") + 1, host, noScroll)).toBe(true);
    expect(posted[0]?.href).toBe("http://x");
  });

  it("posts open-external for a mailto Link", () => {
    const doc = "see [contact](mailto:a@b.c)";
    const state = stateOf(doc);
    const posted: Array<{ type: string; href?: string }> = [];
    const host = { postMessage: (m: { type: string; href?: string }) => posted.push(m) };
    expect(tryOpenLinkAt(state, posOf(doc, "contact"), host, noScroll)).toBe(true);
    expect(posted[0]?.href).toBe("mailto:a@b.c");
  });

  it("decodes the URL before posting (backslash-escaped colon)", () => {
    // CommonMark allows backslash-escaping the URL's bytes; the raw slice
    // is `https\:example.com`, decoded `https:example.com`. We post the
    // decoded form so the host's isAllowedUrl + Uri.parse see clean bytes.
    const doc = "see [t](https\\://example.com)";
    const state = stateOf(doc);
    const posted: Array<{ type: string; href?: string }> = [];
    const host = { postMessage: (m: { type: string; href?: string }) => posted.push(m) };
    expect(tryOpenLinkAt(state, posOf(doc, "[t]") + 1, host, noScroll)).toBe(true);
    expect(posted[0]?.href).toBe("https://example.com");
  });

  it("opens the saved href of `<…\\\\>` when later prose has another `>)`", () => {
    // Stock @lezer/markdown 1.8.1 extends this URL to the later `>)` and posts
    // `…a(b)\\>) then `; patches/@lezer__markdown@1.8.1.patch fixes it.
    const doc = "see [t](<https://example.test/a(b)\\\\>) then >)";
    const state = stateOf(doc);
    const posted: Array<{ type: string; href?: string }> = [];
    const host = { postMessage: (m: { type: string; href?: string }) => posted.push(m) };
    expect(tryOpenLinkAt(state, posOf(doc, "[t]") + 1, host, noScroll)).toBe(true);
    expect(posted[0]?.href).toBe("https://example.test/a(b)\\");
    let link: SyntaxNode | null = syntaxTree(state).resolveInner(posOf(doc, "[t]") + 1, 1);
    while (link && link.name !== "Link") {
      link = link.parent;
    }
    expect(doc.slice(link?.to)).toBe(" then >)");
  });
});

// ---- open-link (relative workspace) branch ----
//
// Mirrors the "safe URLs" fixture convention: the doc is prefixed with
// `"see "` so the Link node starts at pos ≥ 4 and the default caret-at-0
// selection stays OUTSIDE it (otherwise the revealed-link guard returns
// false vacuously). `linkPos` lands on the inline link text so the click
// resolves to the Link node. `host.posted` collects the messages.
function setupLink(markup: string): {
  host: LinkOpenHost & { posted: WebviewToHost[] };
  state: EditorState;
  linkPos: number;
} {
  const doc = `see ${markup}`;
  const state = stateOf(doc);
  const posted: WebviewToHost[] = [];
  const host = { posted, postMessage: (m: WebviewToHost) => posted.push(m) };
  // Position on the first inline text char of the link label (`[X` → `X`).
  const linkPos = posOf(doc, markup) + 1;
  return { host, state, linkPos };
}

describe("tryOpenLinkAt — open-link (relative workspace)", () => {
  it("posts open-link for a relative .md link", () => {
    const { host, state, linkPos } = setupLink("[go](./other.md)");
    expect(tryOpenLinkAt(state, linkPos, host, noScroll)).toBe(true);
    expect(host.posted).toContainEqual({
      protocol: PROTOCOL_VERSION,
      type: "open-link",
      href: "./other.md",
    });
  });

  it("posts open-link for a parent-relative .md link", () => {
    const { host, state, linkPos } = setupLink("[go](../notes/other.md)");
    expect(tryOpenLinkAt(state, linkPos, host, noScroll)).toBe(true);
    expect(host.posted).toContainEqual({
      protocol: PROTOCOL_VERSION,
      type: "open-link",
      href: "../notes/other.md",
    });
  });

  it("posts open-link (fragment retained) for a .md link with a #fragment", () => {
    const { host, state, linkPos } = setupLink("[go](./other.md#sec)");
    expect(tryOpenLinkAt(state, linkPos, host, noScroll)).toBe(true);
    expect(host.posted).toContainEqual({
      protocol: PROTOCOL_VERSION,
      type: "open-link",
      href: "./other.md#sec",
    });
  });

  it("still posts open-external for an https link", () => {
    const { host, state, linkPos } = setupLink("[go](https://example.com)");
    expect(tryOpenLinkAt(state, linkPos, host, noScroll)).toBe(true);
    expect(host.posted).toContainEqual({
      protocol: PROTOCOL_VERSION,
      type: "open-external",
      href: "https://example.com",
    });
  });

  it("posts open-link for a relative non-.md link", () => {
    const { host, state, linkPos } = setupLink("[img](./photo.png)");
    expect(tryOpenLinkAt(state, linkPos, host, noScroll)).toBe(true);
    expect(host.posted).toEqual([
      { protocol: PROTOCOL_VERSION, type: "open-link", href: "./photo.png" },
    ]);
  });

  it("does not post for an absolute file link (falls to caret move)", () => {
    const { host, state, linkPos } = setupLink("[x](/abs.png)");
    expect(tryOpenLinkAt(state, linkPos, host, noScroll)).toBe(false);
    expect(host.posted).toEqual([]);
  });

  // NOTE: backslash rejection is asserted deterministically in the HOST matrix
  // (Task 2 "rejects a backslash path") — handleOpenLink takes a raw string with
  // no markdown parse. A webview-side backslash test would have to thread a `\`
  // through the Lezer markdown parser + decodeMarkdownDestination (CommonMark
  // backslash-escape semantics), which is fragile; the webview `includes("\\")`
  // guard is defense-in-depth and its behaviour is pinned host-side.

  it("does not post for a fragment-only link", () => {
    const { host, state, linkPos } = setupLink("[x](#sec)");
    expect(tryOpenLinkAt(state, linkPos, host, noScroll)).toBe(false);
    expect(host.posted).toEqual([]);
  });
});

describe("openLinkAtCaretCommand", () => {
  it.each([
    ["src/foo.ts", "open-link"],
    ["other.md", "open-link"],
    ["https://x.y", "open-external"],
  ])("opens %s with %s", (href, type) => {
    const host = { postMessage: vi.fn() };
    const view = settledMount({ state: stateOf(`[t](${href})`, { anchor: 1 }) });
    try {
      expect(openLinkAtCaretCommand(host, noScroll)(view)).toBe(true);
      expect(host.postMessage).toHaveBeenCalledExactlyOnceWith({
        protocol: PROTOCOL_VERSION,
        type,
        href,
      });
    } finally {
      view.destroy();
    }
  });

  it.each(["plain text", "[t](/abs.ts)"])("falls through on %s", (doc) => {
    const host = { postMessage: vi.fn() };
    const view = settledMount({ state: stateOf(doc, { anchor: 1 }) });
    try {
      expect(openLinkAtCaretCommand(host, noScroll)(view)).toBe(false);
      expect(host.postMessage).not.toHaveBeenCalled();
    } finally {
      view.destroy();
    }
  });
});

describe("quollLinkKeymap precedence", () => {
  it.each([
    ["see [`src/a.ts:1`](b.md)", "open-link", 1],
    ["see `src/a.ts:1`", "open-code-reference", 1],
    ["see plain text", undefined, 2],
  ])("routes Mod-Enter in %s", (doc, type, lines) => {
    const host = { postMessage: vi.fn() };
    const view = settledMount({
      state: EditorState.create({
        doc,
        selection: { anchor: 7 },
        extensions: [
          Prec.default(keymap.of(defaultKeymap)),
          markdown(),
          quollLinkKeymap(host),
          quollCodeRefKeymap(host),
        ],
      }),
    });
    try {
      // CodeMirror resolves Mod to Ctrl or Meta once at load time.
      const handled = [{ ctrlKey: true }, { metaKey: true }].filter((mods) =>
        runScopeHandlers(
          view,
          new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...mods }),
          "editor"
        )
      );
      expect(handled).toHaveLength(1);
      if (type === undefined) {
        expect(host.postMessage).not.toHaveBeenCalled();
      } else {
        expect(host.postMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ type }));
        expect(view.state.sliceDoc()).toBe(doc);
      }
      expect(view.state.doc.lines).toBe(lines);
    } finally {
      view.destroy();
    }
  });
});

describe("tryOpenLinkAt — unsafe URLs (render-gate INERT)", () => {
  const hostile: Array<[string, string]> = [
    ["javascript scheme", "javascript:alert(1)"],
    ["javascript scheme with backslash colon", "javascript\\:alert(1)"],
    // The earlier draft used `"java\\nscript:alert(1)"` (literal backslash
    // + n) which does NOT exercise the C0 bypass —
    // decodeMarkdownDestination's backslash
    // escape only triggers on ASCII punctuation (CommonMark §2.4) and `n`
    // is not in that set, so the slice stayed as `java\nscript:alert(1)`
    // (literal backslash + n) and isAllowedUrl's scheme regex fell
    // through to "relative path, accept", letting the test pass for the
    // WRONG reason. The numeric entity `&#10;` decodes to a literal LF
    // (0x0A) that isAllowedUrl's C0 regex actually catches.
    ["javascript with C0 bypass (numeric entity)", "java&#10;script:alert(1)"],
    ["data scheme", "data:text/html,<script>alert(1)</script>"],
    ["protocol-relative", "//evil.example/x"],
    // Task 2's host matrix and Task 9's integration matrix BOTH carry
    // the backslash variant; keep this unit matrix symmetric so the
    // DRIFT WARNING invariant (both matrices cover the same hostile-URL
    // attack-scenario set) stays in sync. (The two C0-bypass rows —
    // inline `java&#10;script:...` and trailing `...example.com&#10;` —
    // deliberately differ by protocol design: webview ships the raw
    // entity form `&#10;`, host receives the post-decode literal `\n` —
    // so the matrices are not byte-identical, just attack-equivalent.)
    ["protocol-relative backslash", "\\\\evil.example/x"],
    ["vbscript scheme", "vbscript:msgbox"],
    ["javascript via numeric entity", "javascript&#58;alert(1)"],
    ["javascript via hex entity", "javascript&#x3A;alert(1)"],
    ["javascript via named entity", "javascript&colon;alert(1)"],
    ["javascript via surrogate substitute (NUL after decode)", "javascript&#xD800;:alert(1)"],
    // Trailing-C0 bypass (review-cycle 1 C1): `&#10;` decodes to a
    // literal LF. With the pre-fix trim-before-check order, trim()
    // would strip the trailing LF and the URL would pass. The fix moves
    // the C0 check ahead of trim(), so the trailing LF is rejected.
    ["trailing C0 via entity (&#10;)", "https://example.com&#10;"],
  ];

  // Same `"see "` prefix convention as the safe-URL block above — without
  // it the revealed-link guard short-circuits before any URL-gate code
  // runs, leaving the unsafe-URL matrix vacuously green. Prefixing keeps
  // the caret at pos 0 (default) OUTSIDE every Link's range and forces
  // the URL gate to run, so a regression in isAllowedUrl / scheme /
  // decode would flip these tests red.
  for (const [label, url] of hostile) {
    it(`does NOT post open-external for ${label}`, () => {
      const doc = `see [t](${url})`;
      const state = stateOf(doc);
      const posted: unknown[] = [];
      const host = { postMessage: (m: unknown) => posted.push(m) };
      const handled = tryOpenLinkAt(state, posOf(doc, "[t]") + 1, host, noScroll);
      // Two acceptable outcomes:
      //   (a) handled=false (caller falls through; caret moves into link
      //       and the user can edit/delete the unsafe URL)
      //   (b) handled=true with NO postMessage (silent swallow)
      // Either keeps the URL INERT. We assert the security invariant
      // (zero postMessage), and accept whichever handled flag the impl
      // returns. The chosen impl (Task 7) returns false to keep UX
      // consistent (click on unsafe → caret move → reveal).
      expect(posted).toEqual([]);
      expect(handled).toBe(false);
    });
  }
});

describe("tryOpenLinkAt — non-launchable safe URLs", () => {
  it("does NOT post for a relative path", () => {
    const doc = "see [t](/relative)";
    const state = stateOf(doc);
    const posted: unknown[] = [];
    const host = { postMessage: (m: unknown) => posted.push(m) };
    expect(tryOpenLinkAt(state, posOf(doc, "[t]") + 1, host, noScroll)).toBe(false);
    expect(posted).toEqual([]);
  });

  it("does NOT post for a fragment-only URL", () => {
    const doc = "see [t](#frag)";
    const state = stateOf(doc);
    const posted: unknown[] = [];
    const host = { postMessage: (m: unknown) => posted.push(m) };
    expect(tryOpenLinkAt(state, posOf(doc, "[t]") + 1, host, noScroll)).toBe(false);
    expect(posted).toEqual([]);
  });
});

describe("tryOpenLinkAt — non-Link positions", () => {
  it("returns false when the position is in plain paragraph text", () => {
    const doc = "just a paragraph";
    const state = stateOf(doc);
    const posted: unknown[] = [];
    const host = { postMessage: (m: unknown) => posted.push(m) };
    expect(tryOpenLinkAt(state, 3, host, noScroll)).toBe(false);
    expect(posted).toEqual([]);
  });

  it("returns false when the Link is reference-form (no URL child)", () => {
    // Prefix preserved so the test pins "reference-form has no URL child
    // → return false" specifically, NOT "revealed guard fires first".
    const doc = "see [ref][def]\n\n[def]: https://example.com";
    const state = stateOf(doc);
    const posted: unknown[] = [];
    const host = { postMessage: (m: unknown) => posted.push(m) };
    expect(tryOpenLinkAt(state, posOf(doc, "[ref]") + 1, host, noScroll)).toBe(false);
    expect(posted).toEqual([]);
  });

  it("returns false for an Image (![alt](url)) — C7 owns image clicks", () => {
    const doc = "see ![alt](https://example.com)";
    const state = stateOf(doc);
    const posted: unknown[] = [];
    const host = { postMessage: (m: unknown) => posted.push(m) };
    expect(tryOpenLinkAt(state, posOf(doc, "alt"), host, noScroll)).toBe(false);
    expect(posted).toEqual([]);
  });
});

describe("tryOpenLinkAt — already revealed link (caret in link)", () => {
  // If the user has caret INSIDE the link (the linkReveal provider is
  // showing it REVEALED), the click should be
  // a caret repositioning — not an external open. tryOpenLinkAt returns
  // false so the caller falls through to default CM behaviour.
  it("returns false when state.selection intersects the Link node", () => {
    const doc = "[link](https://example.com)";
    // Caret inside the inline content `link`.
    const state = stateOf(doc, EditorSelection.single(3));
    const posted: unknown[] = [];
    const host = { postMessage: (m: unknown) => posted.push(m) };
    // Click at position 3 (same as selection) — but the contract is "if
    // CURRENT selection intersects, do not open", so even a click that
    // would otherwise open returns false.
    expect(tryOpenLinkAt(state, 3, host, noScroll)).toBe(false);
    expect(posted).toEqual([]);
  });

  it("returns false when any cursor in a multi-cursor selection intersects the Link", () => {
    const doc = "[link](https://example.com) and other text";
    const state = stateOf(
      doc,
      // mainIndex 1: the intersecting cursor must be SECONDARY, otherwise a regression
      // that read `state.selection.main` instead of `.ranges` (link-handlers.ts's
      // selectionIntersects) would still find it and this test would stay green.
      EditorSelection.create(
        [
          EditorSelection.cursor(3), // inside the link — secondary
          EditorSelection.cursor(35), // far away — main
        ],
        1
      )
    );
    expect(state.selection.ranges).toHaveLength(2); // the fixture is really multi-cursor
    // …and the intersecting cursor is the SECONDARY one — the property `mainIndex: 1`
    // exists for. Without this line a reorder of the two ranges (which makes
    // EditorSelection.create renormalise and recompute mainIndex) would silently promote
    // cursor(3) to `main` and re-vacate the test against a `.main`-only regression.
    expect(state.selection.main.head).toBe(35);
    const posted: unknown[] = [];
    const host = { postMessage: (m: unknown) => posted.push(m) };
    expect(tryOpenLinkAt(state, 3, host, noScroll)).toBe(false);
    expect(posted).toEqual([]);
  });
});

describe("tryOpenLinkAt — MAX_HREF_LENGTH guard", () => {
  it("returns false (and does not post) for href exceeding MAX_HREF_LENGTH", async () => {
    // Build a doc with an https URL longer than MAX_HREF_LENGTH. We use
    // path padding so the scheme stays valid. MAX_HREF_LENGTH = 8KB
    // (8192 chars); pick a path 9000 chars long so the total URL
    // comfortably exceeds the cap. `"see "` prefix keeps the
    // default-caret-at-0 outside the Link's revealed-guard boundary.
    const { MAX_HREF_LENGTH } = await import("../../src/shared/protocol.js");
    const padding = "a".repeat(MAX_HREF_LENGTH);
    const doc = `see [t](https://x/${padding})`;
    const state = stateOf(doc);
    const posted: unknown[] = [];
    const host = { postMessage: (m: unknown) => posted.push(m) };
    expect(tryOpenLinkAt(state, posOf(doc, "[t]") + 1, host, noScroll)).toBe(false);
    expect(posted).toEqual([]);
  });

  it("accepts href at exactly MAX_HREF_LENGTH", async () => {
    const { MAX_HREF_LENGTH } = await import("../../src/shared/protocol.js");
    // Build a URL whose total decoded length equals MAX_HREF_LENGTH.
    // Construct it from a fixed prefix + path padding.
    const prefix = "https://x/";
    const padding = "a".repeat(MAX_HREF_LENGTH - prefix.length);
    const href = `${prefix}${padding}`;
    expect(href.length).toBe(MAX_HREF_LENGTH);
    const doc = `see [t](${href})`;
    const state = stateOf(doc);
    const posted: Array<{ type: string; href?: string }> = [];
    const host = { postMessage: (m: { type: string; href?: string }) => posted.push(m) };
    expect(tryOpenLinkAt(state, posOf(doc, "[t]") + 1, host, noScroll)).toBe(true);
    expect(posted[0]?.href).toBe(href);
  });
});

// Invariant: every gate-reject bail in tryOpenLinkAt emits exactly one
// `[quoll] link not opened: …` warn so a "this link does nothing" report has a
// triage trail (rationale + why this is NOT a "dead click" live on
// `warnLinkNotOpened` in src/webview/cm/link-handlers.ts). These tests pin the
// message shape AND the NO-URL POLICY: the detail must never carry the href or
// any slice of it.
describe("tryOpenLinkAt — gate-reject bails warn", () => {
  /** Click the link at `marker` and report everything the call did: its return
   *  value, the messages posted, and the console.warn calls. `open` is
   *  injectable so the simulated-drift test below can drive a re-imported
   *  module through the same seam. */
  function clickLink(
    doc: string,
    marker: string,
    open: typeof tryOpenLinkAt = tryOpenLinkAt
  ): { warnings: unknown[][]; handled: boolean; posted: unknown[] } {
    const state = stateOf(doc);
    const posted: unknown[] = [];
    const host = { postMessage: (m: unknown) => posted.push(m) };
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const handled = open(state, posOf(doc, marker) + 1, host, noScroll);
      // Structural backstop: tryOpenLinkAt returns true ONLY when it posted, so
      // a bail must post nothing and an open must post exactly one message.
      // Asserted here (not only at the call sites) so a gate-reject test added
      // later inherits the invariant instead of having to remember it.
      if (handled) {
        expect(posted).toHaveLength(1);
      } else {
        expect(posted).toEqual([]);
      }
      return { warnings: warnSpy.mock.calls.map((c) => [...c]), handled, posted };
    } finally {
      warnSpy.mockRestore();
    }
  }

  it("warns with the rejected URL's scheme when the URL is not in the allowlist", () => {
    const { warnings, handled, posted } = clickLink("see [t](javascript:alert(1))", "[t]");
    expect(handled).toBe(false);
    expect(posted).toEqual([]);
    expect(warnings).toEqual([
      ["[quoll] link not opened: URL not in allowlist", { scheme: "javascript" }],
    ]);
    // The scheme token is safe to log; the URL body ("alert(1)") is not.
    expect(JSON.stringify(warnings)).not.toContain("alert(1)");
  });

  it('warns with scheme "(none)" when the rejected URL carries no scheme', () => {
    const { warnings, handled, posted } = clickLink("see [t](//evil.example/x)", "[t]");
    expect(handled).toBe(false);
    expect(posted).toEqual([]);
    expect(warnings).toEqual([
      ["[quoll] link not opened: URL not in allowlist", { scheme: "(none)" }],
    ]);
    expect(JSON.stringify(warnings)).not.toContain("evil.example");
  });

  it("collapses an unknown scheme token to an opaque marker (kilobyte-scale run)", async () => {
    const { MAX_HREF_LENGTH } = await import("../../src/shared/protocol.js");
    // `schemeOf`'s regex bounds the ALPHABET of the pre-colon run, not its
    // LENGTH: a crafted `<thousands of scheme-legal chars>:` destination reaches
    // the allowlist-reject warn with the whole run as `scheme`. Size the href to
    // land EXACTLY on MAX_HREF_LENGTH so the earlier length gate cannot fire —
    // this test must exercise the allowlist-reject branch, not that one.
    const token = "a".repeat(MAX_HREF_LENGTH - 2);
    const href = `${token}:x`;
    expect(href.length).toBe(MAX_HREF_LENGTH);
    const { warnings, handled, posted } = clickLink(`see [t](${href})`, "[t]");
    expect(handled).toBe(false);
    expect(posted).toEqual([]);
    expect(warnings).toEqual([
      ["[quoll] link not opened: URL not in allowlist", { scheme: "(unrecognised)" }],
    ]);
    // The NO-URL POLICY assertion proper: not one byte of the token may appear.
    expect(JSON.stringify(warnings)).not.toContain(token);
    // …and no PREFIX of it either — catches a truncating "fix" (`slice(0, n)`)
    // that the whole-token check above would sail straight past.
    expect(JSON.stringify(warnings)).not.toContain("aa");
  });

  // The reason a length cap was not the fix (review cycle 3): a short pre-colon
  // run is still href bytes. This destination is 28 chars — comfortably under
  // any plausible cap — and every one of them is the author's private business.
  it("collapses a short but private-looking scheme token to an opaque marker", () => {
    const href = "MyVault-Passw0rd.notes:entry";
    const { warnings, handled, posted } = clickLink(`see [t](${href})`, "[t]");
    expect(handled).toBe(false);
    expect(posted).toEqual([]);
    expect(warnings).toEqual([
      ["[quoll] link not opened: URL not in allowlist", { scheme: "(unrecognised)" }],
    ]);
    // Check the lowercased form too: `schemeOf` lowercases before matching, so a
    // leak would surface as `myvault-passw0rd.notes`, which an as-written
    // substring check on the original spelling would miss.
    const logged = JSON.stringify(warnings);
    for (const secret of [href, href.toLowerCase(), "MyVault", "myvault", "Passw0rd", "entry"]) {
      expect(logged).not.toContain(secret);
    }
  });

  // Length must not re-enter the decision by any door. Every leak this file has
  // shipped was a length rule that looked safe, so the classification has to
  // hold at the one size no "short tokens are fine" shortcut can sit below: the
  // shortest token the scheme grammar admits at all. Passing this can only be
  // done by classifying, never by measuring.
  it("collapses an unrecognised scheme token of the shortest possible length", () => {
    const { warnings, handled, posted } = clickLink("see [t](a:entry)", "[t]");
    expect(handled).toBe(false);
    expect(posted).toEqual([]);
    expect(warnings).toEqual([
      ["[quoll] link not opened: URL not in allowlist", { scheme: "(unrecognised)" }],
    ]);
  });

  // Triage value must survive the classification: these are the schemes the
  // render and open gates exist to block, so a blocked-link report is
  // only actionable while the warn still names them. Pins LOGGABLE_SCHEMES
  // against being quietly emptied "for safety".
  it.each([
    ["javascript", "javascript:alert(1)"],
    ["vbscript", "vbscript:msgbox"],
    ["data", "data:text/html,<script>alert(1)</script>"],
    ["blob", "blob:https://example.com/uuid"],
    ["file", "file:///etc/passwd"],
    ["about", "about:blank"],
  ])("still names the known dangerous scheme %s", (scheme, href) => {
    const { warnings, handled, posted } = clickLink(`see [t](${href})`, "[t]");
    expect(handled).toBe(false);
    expect(posted).toEqual([]);
    expect(warnings).toEqual([["[quoll] link not opened: URL not in allowlist", { scheme }]]);
  });

  it("warns when the URL exceeds MAX_HREF_LENGTH, without logging the URL", async () => {
    const { MAX_HREF_LENGTH } = await import("../../src/shared/protocol.js");
    const padding = "a".repeat(MAX_HREF_LENGTH);
    const { warnings, handled, posted } = clickLink(`see [t](https://x/${padding})`, "[t]");
    expect(handled).toBe(false);
    expect(posted).toEqual([]);
    // Length + cap are safe to log; the URL itself is not. `https://x/` is the
    // 10 chars the padded path adds to.
    expect(warnings).toEqual([
      [
        "[quoll] link not opened: URL exceeds MAX_HREF_LENGTH",
        { length: MAX_HREF_LENGTH + 10, max: MAX_HREF_LENGTH },
      ],
    ]);
    expect(JSON.stringify(warnings)).not.toContain(padding.slice(0, 32));
  });

  // The non-openable-scheme bail is UNREACHABLE through the real gate:
  // url-allowlist's ALLOWED_URL_SCHEMES and link-handlers' OPENABLE_SCHEMES
  // are the same set by construction, so any scheme-bearing URL that
  // survives isAllowedUrl is launchable by construction. The branch exists
  // as drift insurance (same rationale as the host arm's mirror in
  // src/extension/links/handle-open-external.ts), so pin it by simulating
  // the drift: stub isAllowedUrl to accept everything and feed an `ftp:` URL.
  it("warns when an allowlisted URL carries a non-openable scheme (simulated drift)", async () => {
    vi.resetModules();
    vi.doMock("../../src/markdown/url-allowlist.js", () => ({ isAllowedUrl: () => true }));
    try {
      const { tryOpenLinkAt: openWithEverythingAllowlisted } = await import(
        "../../src/webview/cm/link-handlers.js"
      );
      const { warnings, handled, posted } = clickLink(
        "see [t](ftp://example.com/file)",
        "[t]",
        openWithEverythingAllowlisted
      );
      expect(handled).toBe(false);
      expect(posted).toEqual([]);
      expect(warnings).toEqual([
        ["[quoll] link not opened: scheme not in OPENABLE_SCHEMES", { scheme: "ftp" }],
      ]);
    } finally {
      vi.doUnmock("../../src/markdown/url-allowlist.js");
      vi.resetModules();
    }
  });

  // The `unresolved-fragment` bail needs an EXHAUSTED 500 ms parse budget, which
  // a fixture can only reach with a multi-megabyte document — too slow to be
  // worth a unit test, and the resolver side is pinned deterministically in
  // test/webview/cm-link-resolve.test.ts. So pin the HANDLER's response to the
  // arm through the same doMock seam the simulated-drift test above uses: it
  // must warn (a real heading that the parse never reached must not vanish
  // silently) and it must warn with the budget ALONE — the slug is href-derived
  // and the NO-URL POLICY keeps it off the console.
  it("warns when a fragment could not be resolved within the parse budget", async () => {
    vi.resetModules();
    vi.doMock("../../src/webview/cm/link-resolve.js", async (importOriginal) => ({
      ...(await importOriginal<typeof import("../../src/webview/cm/link-resolve.js")>()),
      resolveLinkTarget: () => ({ kind: "unresolved-fragment" }),
    }));
    try {
      const { tryOpenLinkAt: openWithExhaustedBudget } = await import(
        "../../src/webview/cm/link-handlers.js"
      );
      const { warnings, handled, posted } = clickLink(
        "see [t](#secret-heading-name)",
        "[t]",
        openWithExhaustedBudget
      );
      expect(handled).toBe(false);
      expect(posted).toEqual([]);
      // 500 mirrors FRAGMENT_PARSE_BUDGET_MS (module-private in link-handlers).
      expect(warnings).toEqual([
        [
          "[quoll] link not opened: fragment target unresolved (parse budget exhausted)",
          { budgetMs: 500 },
        ],
      ]);
      expect(JSON.stringify(warnings)).not.toContain("secret-heading-name");
    } finally {
      vi.doUnmock("../../src/webview/cm/link-resolve.js");
      vi.resetModules();
    }
  });

  // The NO-URL POLICY's STRICTEST field. A rejection arm's `schemeToken` is
  // PICKED from a fixed literal set in link-target.ts, so it cannot carry href
  // bytes by construction; `slug` can — it IS href bytes, and a heading name is
  // private text (`#project-atlas-launch-date`). link-target.ts's header calls
  // it "neither posted nor logged": the not-POSTED half is pinned by the
  // fragment tests' exploding host, and this is the not-LOGGED half, which
  // nothing else covers. Both declining fragment arms are driven, because they
  // fail differently: the UNMATCHED one is silent by design, and the
  // UNRESOLVED one is the arm that actually reaches the console.
  it("never logs the slug on either declining fragment arm", async () => {
    const slug = "project-atlas-launch-date";
    const doc = `# One\n\nsee [t](#${slug}) end\n`;
    // Unmatched: no heading produces this slug, so the click falls through to a
    // caret move — and says nothing at all.
    const unmatched = clickLink(doc, "[t]");
    expect(unmatched.handled).toBe(false);
    expect(unmatched.posted).toEqual([]);
    expect(unmatched.warnings).toEqual([]);

    // Unresolved: same doMock seam as the budget test above. This arm DOES warn,
    // so it is the one where a slug could plausibly ride along in the detail.
    vi.resetModules();
    vi.doMock("../../src/webview/cm/link-resolve.js", async (importOriginal) => ({
      ...(await importOriginal<typeof import("../../src/webview/cm/link-resolve.js")>()),
      resolveLinkTarget: () => ({ kind: "unresolved-fragment" }),
    }));
    try {
      const { tryOpenLinkAt: openWithExhaustedBudget } = await import(
        "../../src/webview/cm/link-handlers.js"
      );
      const unresolved = clickLink(doc, "[t]", openWithExhaustedBudget);
      expect(unresolved.handled).toBe(false);
      expect(unresolved.warnings).toHaveLength(1);
      // Substrings too, not just the whole slug: a truncating "fix" or a partial
      // echo would sail past a whole-string check.
      for (const emitted of [unmatched.warnings, unresolved.warnings]) {
        const logged = JSON.stringify(emitted);
        for (const secret of [slug, "project-atlas", "atlas", "launch-date"]) {
          expect(logged).not.toContain(secret);
        }
      }
    } finally {
      vi.doUnmock("../../src/webview/cm/link-resolve.js");
      vi.resetModules();
    }
  });

  it("does not warn on the open path", () => {
    const { warnings, handled, posted } = clickLink("see [t](https://example.com)", "[t]");
    expect(handled).toBe(true);
    expect(posted).toHaveLength(1);
    expect(warnings).toEqual([]);
  });
});

// Review-cycle 1 (C2): `host.postMessage` is the only sync-throw site in
// tryOpenLinkAt and was previously unguarded. Asymmetric with
// `postEditMessage` in src/webview/editor.ts which wraps the same call in
// try/catch + `[quoll]` log. A throw on a disposed panel / structured-
// clone edge case would escape through `handleLinkMouseDown` → CM's
// mousedown handler with no log and no preventDefault, leaving the click
// silently broken.
describe("tryOpenLinkAt — host.postMessage failure (review-cycle 1 C2)", () => {
  it("returns false and logs [quoll] when postMessage throws", () => {
    const doc = "see [t](https://example.com)";
    const state = stateOf(doc);
    const host: LinkOpenHost = {
      postMessage: () => {
        throw new Error("simulated transport detach");
      },
    };
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      expect(tryOpenLinkAt(state, posOf(doc, "[t]") + 1, host, noScroll)).toBe(false);
      expect(errorSpy).toHaveBeenCalledWith(
        "[quoll] postMessage(link-open) failed",
        expect.any(Error)
      );
    } finally {
      errorSpy.mockRestore();
    }
  });
});

// ---- handleLinkMouseDown + quollLinkClickHandler (Task 8) ----

/** Mock EditorView shaped for handleLinkMouseDown. The helper only reads
 *  `view.state` (for tryOpenLinkAt) and `view.posAtCoords` (for the
 *  coord → pos resolution). Cast-as-EditorView is safe because the
 *  helper's surface is narrow. */
function makeMockView(
  state: EditorState,
  posAtCoords: (coords: { x: number; y: number }) => number | null
): EditorView {
  return {
    state,
    posAtCoords,
  } as unknown as EditorView;
}

/** Mock MouseEvent with the fields handleLinkMouseDown reads. */
function makeMockEvent(
  button: number,
  clientX = 100,
  clientY = 50
): MouseEvent & { preventDefault: ReturnType<typeof vi.fn> } {
  const preventDefault = vi.fn();
  return {
    button,
    clientX,
    clientY,
    preventDefault,
  } as unknown as MouseEvent & { preventDefault: ReturnType<typeof vi.fn> };
}

describe("handleLinkMouseDown — short-circuit branches", () => {
  // These four fixtures stay a plain EditorState.create rather than going through
  // stateOf(): every one returns before handleLinkMouseDown reaches tryOpenLinkAt, so no
  // tree is ever read and there is nothing for a settle to fix. Settling them anyway
  // would add a parse — and a parse-budget failure mode — to a test about event.button.
  it("returns false for non-left-button (button !== 0); does NOT preventDefault", () => {
    const state = EditorState.create({
      doc: "[t](https://x)",
      extensions: [markdown({ base: markdownLanguage })],
    });
    const event = makeMockEvent(/* button */ 1); // middle click
    const view = makeMockView(state, () => 1);
    const posted: WebviewToHost[] = [];
    const host: LinkOpenHost = { postMessage: (m) => posted.push(m) };
    expect(handleLinkMouseDown(event, view, host)).toBe(false);
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(posted).toEqual([]);
  });

  it("returns false for right-click (button = 2); does NOT preventDefault", () => {
    const state = EditorState.create({
      doc: "[t](https://x)",
      extensions: [markdown({ base: markdownLanguage })],
    });
    const event = makeMockEvent(/* button */ 2);
    const view = makeMockView(state, () => 1);
    const posted: WebviewToHost[] = [];
    const host: LinkOpenHost = { postMessage: (m) => posted.push(m) };
    expect(handleLinkMouseDown(event, view, host)).toBe(false);
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(posted).toEqual([]);
  });

  it("returns false when posAtCoords returns null (click outside text)", () => {
    const state = EditorState.create({
      doc: "[t](https://x)",
      extensions: [markdown({ base: markdownLanguage })],
    });
    const event = makeMockEvent(/* button */ 0);
    const view = makeMockView(state, () => null);
    const posted: WebviewToHost[] = [];
    const host: LinkOpenHost = { postMessage: (m) => posted.push(m) };
    expect(handleLinkMouseDown(event, view, host)).toBe(false);
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(posted).toEqual([]);
  });

  it("returns false when posAtCoords returns a position outside doc range", () => {
    const state = EditorState.create({
      doc: "[t](https://x)",
      extensions: [markdown({ base: markdownLanguage })],
    });
    const event = makeMockEvent(/* button */ 0);
    // posAtCoords returns negative — out of range.
    const view = makeMockView(state, () => -1);
    const posted: WebviewToHost[] = [];
    const host: LinkOpenHost = { postMessage: (m) => posted.push(m) };
    expect(handleLinkMouseDown(event, view, host)).toBe(false);
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(posted).toEqual([]);
  });

  // Review-cycle 1 (C4): the doc-range guard uses strict `pos > doc.length`,
  // so `pos === doc.length` is the boundary-inclusive upper edge that
  // proceeds to tryOpenLinkAt. The lower-bound `-1` case is covered above;
  // without this row the upper edge is unpinned and a future tightening
  // to `pos >= doc.length` would silently break clicks at end-of-doc.
  //
  // What we observe to pin `>` vs `>=`: handleLinkMouseDown reads
  // `view.state` once for the doc-length guard, then AGAIN for the
  // tryOpenLinkAt(view.state, ...) call. A `>=` regression would
  // short-circuit between those reads (returning false before the
  // second access). We count `view.state` accesses with a getter spy —
  // with the current `>` guard, `view.state` is read twice; with the
  // tightened `>=` guard, it is read once. Lezer's resolveInner at
  // pos === doc.length returns Document (not Link), so the URL contract
  // is intentionally NOT asserted here — the pin is purely on the
  // doc-range guard's "let it through" semantics, not on the open path.
  it("does NOT short-circuit when pos === view.state.doc.length (boundary-inclusive upper edge)", () => {
    const realState = stateOf("see [t](https://x)");
    let stateAccessCount = 0;
    const view = {
      get state() {
        stateAccessCount++;
        return realState;
      },
      posAtCoords: () => realState.doc.length,
    } as unknown as EditorView;
    const event = makeMockEvent(/* button */ 0);
    const posted: WebviewToHost[] = [];
    const host: LinkOpenHost = { postMessage: (m) => posted.push(m) };
    // No Link resolves at pos === doc.length (Lezer right-exclusive),
    // so handleLinkMouseDown ends up returning false either way.
    handleLinkMouseDown(event, view, host);
    // `view.state` MUST be read at least twice: once for the doc-length
    // guard, and once for the tryOpenLinkAt(view.state, ...) call past
    // the guard. A `>=` regression makes the second read disappear.
    expect(stateAccessCount).toBeGreaterThanOrEqual(2);
  });
});

describe("handleLinkMouseDown — success / failure paths", () => {
  // Same `"see "` prefix convention as Task 7: default
  // EditorState selection is anchor=0; without the prefix, a Link node
  // starting at pos 0 would trigger tryOpenLinkAt's revealed-guard and
  // mask both the success and unsafe-URL paths.
  it("calls preventDefault AND posts open-external when tryOpenLinkAt succeeds", () => {
    const doc = "see [t](https://example.com)";
    const state = stateOf(doc);
    const event = makeMockEvent(/* button */ 0);
    // Map coords to a pos inside the link's inline text (offset 5 = "[t]"+1).
    const view = makeMockView(state, () => 5);
    const posted: WebviewToHost[] = [];
    const host: LinkOpenHost = { postMessage: (m) => posted.push(m) };
    expect(handleLinkMouseDown(event, view, host)).toBe(true);
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(posted).toHaveLength(1);
    expect((posted[0] as { href: string }).href).toBe("https://example.com");
  });

  it("does NOT preventDefault and returns false when click hits plain text", () => {
    const doc = "just a paragraph";
    const state = stateOf(doc);
    const event = makeMockEvent(/* button */ 0);
    const view = makeMockView(state, () => 4);
    const posted: WebviewToHost[] = [];
    const host: LinkOpenHost = { postMessage: (m) => posted.push(m) };
    expect(handleLinkMouseDown(event, view, host)).toBe(false);
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(posted).toEqual([]);
  });

  it("does NOT preventDefault for unsafe URL clicks (caret-fallthrough preserved)", () => {
    const doc = "see [t](javascript:alert(1))";
    const state = stateOf(doc);
    const event = makeMockEvent(/* button */ 0);
    const view = makeMockView(state, () => 5);
    const posted: WebviewToHost[] = [];
    const host: LinkOpenHost = { postMessage: (m) => posted.push(m) };
    expect(handleLinkMouseDown(event, view, host)).toBe(false);
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(posted).toEqual([]);
  });
});

describe("quollLinkClickHandler — smoke (extension shape is valid)", () => {
  it("constructs and mounts without throwing", () => {
    const parent = document.createElement("div");
    document.body.appendChild(parent);
    const posted: WebviewToHost[] = [];
    // Kept out of stateOf() — it carries the click-handler extension the shared fixture
    // does not — but still settled, so the mounted view is on the same footing as every
    // other fixture that a reader could later be pointed at.
    const view = settledMount({
      parent,
      state: EditorState.create({
        doc: "[link](https://example.com)",
        extensions: [
          markdown({ base: markdownLanguage }),
          quollLinkClickHandler({ postMessage: (m) => posted.push(m) }),
        ],
      }),
    });
    try {
      expect(view.state.doc.length).toBeGreaterThan(0);
      // Real coords-based mousedown synthesis would require layout, which
      // happy-dom does not provide. The branches above pin the helper
      // logic; this smoke only proves the extension wires.
    } finally {
      view.destroy();
    }
  });
});

describe("tryOpenLinkAt — fragments", () => {
  const noHost: LinkOpenHost = {
    postMessage: () => {
      throw new Error("a fragment must not post to the host");
    },
  };

  it("scrolls to the matching heading and posts nothing", () => {
    const doc = "# Getting Started\n\nsee [jump](#getting-started) end\n";
    const scrolled: number[] = [];
    expect(
      tryOpenLinkAt(stateOf(doc), posOf(doc, "jump") + 1, noHost, (p) => scrolled.push(p))
    ).toBe(true);
    expect(scrolled).toEqual([0]);
  });

  it("resolves a duplicate-heading slug to the right occurrence", () => {
    const doc = "# Notes\n\na\n\n# Notes\n\nsee [second](#notes-1) end\n";
    const scrolled: number[] = [];
    expect(
      tryOpenLinkAt(stateOf(doc), posOf(doc, "second") + 1, noHost, (p) => scrolled.push(p))
    ).toBe(true);
    expect(scrolled).toEqual([doc.indexOf("# Notes", 1)]);
  });

  it("falls through to a caret move when no heading matches the slug", () => {
    const doc = "# One\n\nsee [jump](#missing) end\n";
    const scrolled: number[] = [];
    expect(
      tryOpenLinkAt(stateOf(doc), posOf(doc, "jump") + 1, noHost, (p) => scrolled.push(p))
    ).toBe(false);
    expect(scrolled).toEqual([]);
  });

  it("does not scroll when the caret is already inside the link (revealed state)", () => {
    const doc = "# Sec\n\nsee [jump](#sec) end\n";
    const state = stateOf(doc, EditorSelection.cursor(posOf(doc, "jump")));
    const scrolled: number[] = [];
    expect(tryOpenLinkAt(state, posOf(doc, "jump") + 1, noHost, (p) => scrolled.push(p))).toBe(
      false
    );
    expect(scrolled).toEqual([]);
  });
});

describe("handleLinkMouseDown — fragment wiring", () => {
  // The sink does THREE things and each is load-bearing (see scrollToDocumentPos):
  // the caret move, the scroll request, and the re-focus that `preventDefault` on
  // the mousedown would otherwise have suppressed. Assert all three — a test that
  // pins only the caret stays green against a "simplification" to a bare
  // `view.dispatch({ selection })`, which silently deletes the feature's namesake
  // scroll and leaves the caret in an unfocused view.
  it("moves the caret to the heading, scrolls, takes focus, and consumes the click", () => {
    const doc = "# Getting Started\n\nsee [jump](#getting-started) end\n";
    const parent = document.createElement("div");
    document.body.appendChild(parent);
    const dispatched: Transaction[] = [];
    // settledMount: handleLinkMouseDown reaches tryOpenLinkAt, which reads
    // syntaxTree(view.state) — an unsettled mount can miss the heading and turn the
    // fragment into a caret move.
    const view = settledMount({
      parent,
      state: EditorState.create({ doc, extensions: [markdown({ base: markdownLanguage })] }),
      // Capture the transaction so the scroll REQUEST is observable: happy-dom
      // has no layout, so the scroll itself cannot be measured here.
      dispatch: (tr, v) => {
        dispatched.push(tr);
        v.update([tr]);
      },
    });
    // The settle above goes through this same custom dispatch, so its empty transaction
    // lands in `dispatched`. Clear it: the count assertion below is about the CLICK.
    dispatched.length = 0;
    // happy-dom has no layout, so posAtCoords cannot be driven from real
    // coords — stub it to the inline-content position the click would hit.
    view.posAtCoords = () => posOf(doc, "jump") + 1;
    let prevented = false;
    const event = {
      button: 0,
      clientX: 0,
      clientY: 0,
      preventDefault: () => {
        prevented = true;
      },
    } as unknown as MouseEvent;
    const host: LinkOpenHost = {
      postMessage: () => {
        throw new Error("a fragment must not post to the host");
      },
    };
    // Non-vacuity for the focus assertion below: the view does NOT already hold
    // focus, so a passing `hasFocus` afterwards can only come from the sink.
    expect(view.hasFocus).toBe(false);
    expect(handleLinkMouseDown(event, view, host)).toBe(true);
    expect(prevented).toBe(true);
    expect(view.state.selection.main.head).toBe(0);
    // One transaction carrying the scroll effect alongside the selection.
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0].effects).toHaveLength(1);
    expect(view.hasFocus).toBe(true);
    expect(document.activeElement).toBe(view.contentDOM);
    view.destroy();
  });
});

describe("stored Markdown still obeys the open boundary", () => {
  for (const url of [
    "javascript:alert(1)",
    "data:text/html,x",
    "file:///tmp/x",
    "//evil.test/x",
    "javascript&#58;alert(1)",
    "javascript\\&colon;alert(1)",
    "xmpp:user@example.com",
    "https://example.com/path?q=1&b=2",
  ]) {
    const safe = url.startsWith("https:");
    const forms = [
      { doc: `see [target](${url})`, marker: "target" },
      { doc: `see [target][id]\n\n[id]: ${url}`, marker: "target" },
      { doc: `see [target][]\n\n[target]: ${url}`, marker: "target" },
      { doc: `see [target]\n\n[target]: ${url}`, marker: "target" },
      { doc: `# see *[target](${url})*`, marker: "target" },
      { doc: `> see [target](${url})`, marker: "target" },
      { doc: `- see [target](${url})`, marker: "target" },
    ];
    if (/^(?:javascript|data|file|xmpp|https):/.test(url)) {
      forms.push({ doc: `see <${url}>`, marker: url });
    }
    for (const { doc, marker } of forms) {
      it(`opens only safe targets: ${doc}`, () => {
        const posted: WebviewToHost[] = [];
        // This handler opens inline Link nodes; reference and Autolink nodes stay inert.
        const reachesSink = safe && doc.includes("](");
        const handled = tryOpenLinkAt(
          stateOf(doc),
          posOf(doc, marker) + 1,
          { postMessage: (m) => posted.push(m) },
          noScroll
        );
        expect(handled).toBe(reachesSink);
        expect(posted).toEqual(
          reachesSink ? [{ protocol: PROTOCOL_VERSION, type: "open-external", href: url }] : []
        );
      });
    }
  }
});

describe("nested image links open only the outer allowed destination", () => {
  it.each([
    ["javascript:1", "https://example.com", true],
    ["https://example.com/image.png", "javascript:1", false],
    ["https://example.com/image.png", "https://example.com", true],
  ] as const)("image %s inside link %s", (image, outer, opens) => {
    const doc = `see [![target](${image})](${outer})`;
    const posted: WebviewToHost[] = [];
    expect(
      tryOpenLinkAt(
        stateOf(doc),
        posOf(doc, "target") + 1,
        { postMessage: (m) => posted.push(m) },
        noScroll
      )
    ).toBe(opens);
    expect(posted).toEqual(
      opens ? [{ protocol: PROTOCOL_VERSION, type: "open-external", href: outer }] : []
    );
  });
});

describe("tryOpenLinkAt — a bare URL as the label", () => {
  it.each([
    ["[https://a.test](https://b.test)\n\nx", "https://a.test", "https://b.test"],
    ["see [https://a.test/p](https://b.test/q) here\n\nx", "https://a.test/p", "https://b.test/q"],
    // Destination on a blockquote continuation line: a QuoteMark sits between
    // the `(` mark and the URL.
    ["> [https://a.test](\n> https://b.test)\n\nx", "https://a.test", "https://b.test"],
    ["> > [https://a.test](\n> > https://b.test)\n\nx", "https://a.test", "https://b.test"],
  ])("opens the destination, not the label's autolink: %j", (doc, label, href) => {
    const posted: WebviewToHost[] = [];
    const host: LinkOpenHost = { postMessage: (m) => posted.push(m) };
    const state = stateOf(doc, { anchor: doc.length });
    expect(tryOpenLinkAt(state, posOf(doc, label) + 1, host, noScroll)).toBe(true);
    expect(posted).toEqual([{ protocol: PROTOCOL_VERSION, type: "open-external", href }]);
  });

  it("opens nothing for reference form, even though the label is a URL", () => {
    const doc = "[https://a.test][ref]\n\n[ref]: https://b.test\n\nx";
    const posted: WebviewToHost[] = [];
    const host: LinkOpenHost = { postMessage: (m) => posted.push(m) };
    const state = stateOf(doc, { anchor: doc.length });
    expect(tryOpenLinkAt(state, posOf(doc, "https://a.test") + 1, host, noScroll)).toBe(false);
    expect(posted).toEqual([]);
  });
});
