// Non-vacuity pins for scripts/preview/serve.mjs — theme handling, plus the
// seed's protocol version and document EOL (bottom of the file).
//
// Companion to theme-palettes.test.ts, which pins the palette MODULE. This file
// pins the SERVER's use of it, because the two have different failure modes and
// only the palette side was covered:
//
//   • A SUPPLIED but unmapped theme must fail visibly. serve.mjs used to clamp it
//     to "light", which is the A11Y-08b bug in its most dangerous form: the a11y
//     probe's one fatal gate (`frontmatter-text-contrast`) would then measure the
//     LIGHT palette, report a green AA number, and label it `hc-dark`. Nothing
//     downstream can tell a clamped run from a real one — the 500 is the signal.
//   • An ABSENT theme must still default quietly to light. That is not sloppiness
//     to be "simplified" away later: a config need not name a theme, and the
//     preview seeds the real webview via a hand-rolled `document` message whose
//     themeKind must be one the shell's boundary validator accepts — an unknown
//     value there would drop the seed WHOLE and render an empty editor.
//
// Driven through a real listener on an ephemeral port rather than by calling
// normaliseConfig directly, because the property that matters is what a client
// SEES (status + markup), and the clamp regression is invisible at the config
// level — a clamped config is a perfectly valid config.
//
// Fast by construction: `override` short-circuits loadConfig's file read (only the
// --lang cases read a small config file), and the
// /instance route only fills the template. No esbuild bundle is built on this path.
//
// The .mjs import below is untyped, so it carries a line-scoped
// `@ts-expect-error`; everything this file itself authors stays checked by
// `test/build/tsconfig.json` under `pnpm compile`.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Script } from "node:vm";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// @ts-expect-error — plain .mjs with no bundled types; vitest transpiles it.
import * as previewServer from "../../scripts/preview/serve.mjs";
import { PROTOCOL_VERSION } from "../../src/shared/protocol.js";

const { createPreviewServer, listenPreview, parseArgs, PREVIEW_HOST, PREVIEW_PROTOCOL_VERSION } =
  previewServer;

// The <body> stamps a real VS Code webview host applies, restated here as
// literals ON PURPOSE: importing bodyThemeAttrs would make this assertion
// `f(x) === f(x)` and it could never go red. theme-palettes.test.ts pins these
// same strings against styles.css from the other side.
const EXPECTED_BODY = {
  light: { className: "vscode-light", dataThemeKind: "vscode-light" },
  dark: { className: "vscode-dark", dataThemeKind: "vscode-dark" },
  "hc-dark": { className: "vscode-high-contrast", dataThemeKind: "vscode-high-contrast" },
  "hc-light": {
    className: "vscode-high-contrast-light vscode-high-contrast",
    dataThemeKind: "vscode-high-contrast-light",
  },
} as const;

let open: Server | null = null;

// Every test closes its listener here rather than inline: a leaked listener keeps
// the vitest worker's event loop alive and hangs the suite instead of failing it.
afterEach(async () => {
  const server = open;
  open = null;
  if (server) {
    await new Promise<void>((done) => server.close(() => done()));
  }
});

/** Boot the preview server on an ephemeral port and fetch one route (default: the first instance). */
function fetchInstance(override: Record<string, unknown>, path?: string) {
  return fetchFrom({ override }, path);
}

/** The same, from the server's own options. */
async function fetchFrom(opts: Record<string, unknown>, path = "/instance?v=0") {
  const server = createPreviewServer(opts);
  open = server;
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("no ephemeral port");
  }
  const res = await fetch(`http://127.0.0.1:${address.port}${path}`);
  return { status: res.status, body: await res.text() };
}

describe("preview server — a supplied but unmapped theme fails visibly", () => {
  it("returns 500 naming the unknown theme, and renders NO light markup", async () => {
    // "drak" is a plausible typo in preview.config.mjs / a probe invocation, which
    // is exactly how this reaches a user — not as a wild string.
    const { status, body } = await fetchInstance({ theme: "drak", content: "# hi\n" });

    expect(status).toBe(500);
    expect(body).toContain('unknown theme "drak"');
    // The load-bearing half. A 500 with light markup in it would still be a
    // regression if the status ever softened, and "renders light silently" is the
    // precise failure being guarded — so assert the light stamp is ABSENT, not
    // merely that an error was mentioned somewhere.
    expect(body).not.toContain("vscode-light");
  });
});

describe("preview server — an absent theme still defaults to light", () => {
  it("renders 200 with the light stamp (seed-drop protection, deliberately kept)", async () => {
    const { status, body } = await fetchInstance({ content: "# hi\n" });

    expect(status).toBe(200);
    expect(body).toContain('<body class="vscode-light"');
  });
});

describe("preview server — every real themeKind renders under its own label", () => {
  for (const [kind, { className, dataThemeKind }] of Object.entries(EXPECTED_BODY)) {
    it(`${kind}: 200, stamps its own <body>, and seeds the wire kind unchanged`, async () => {
      const { status, body } = await fetchInstance({ theme: kind, content: "# hi\n" });

      expect(status).toBe(200);
      // Matched as the whole attribute, not a substring: `vscode-high-contrast` is
      // a prefix of `vscode-high-contrast-light`, so a bare `toContain` would pass
      // on the wrong stamp for two of the four kinds.
      expect(body).toContain(
        `<body class="${className}" data-vscode-theme-kind="${dataThemeKind}"`
      );
      // The seed carries the WIRE value (`hc-light`), not the DOM stamp — this is
      // the label the a11y probe's report is filed under, so it must equal what
      // was asked for rather than anything coerced along the way.
      expect(body).toContain(`var THEME_KIND = ${JSON.stringify(kind)};`);
    });
  }
});

// The seed is a hand-rolled `document` message, so it must carry what the
// shell's boundary validator requires: the CURRENT protocol version and a wire
// `eol`. Either one wrong drops the seed whole — an empty editor, no error page.
describe("preview server — the seed carries the current protocol and a wire eol", () => {
  it("restates PROTOCOL_VERSION exactly (serve.mjs cannot import the TS constant)", () => {
    expect(PREVIEW_PROTOCOL_VERSION).toBe(PROTOCOL_VERSION);
  });

  it("a served instance seeds that protocol version, an eol and the epoch pair", async () => {
    // Revert-check: put `protocol: 1` back in preview.template.html → red.
    const { status, body } = await fetchInstance({ content: "# hi\n" });

    expect(status).toBe(200);
    expect(body).toContain(`protocol: ${PROTOCOL_VERSION},`);
    expect(body).toContain("eol: DOC_EOL,");
    expect(body).toContain("externalEpoch: 0,");
    expect(body).toContain("epochGeneration: 1,");
    expect(body).toContain("settledEditId: 0,");
    // Absent eol: read off the doc's bytes (LF here).
    expect(body).toContain('var DOC_EOL = "\\n";');
  });

  it('eol: "crlf" seeds "\\r\\n" for a document with no line break', async () => {
    // The no-newline CRLF document is the case the explicit override exists for:
    // its bytes carry no EOL evidence.
    const noNewline = await fetchInstance({ eol: "crlf", content: "a" });
    expect(noNewline.status).toBe(200);
    expect(noNewline.body).toContain('var DOC_EOL = "\\r\\n";');
    expect(noNewline.body).toContain('var DOC = "a";');
  });

  it('eol: "crlf" canonicalises mixed content the way the host does', async () => {
    const mixed = await fetchInstance({ eol: "crlf", content: "a\nb\r\nc\rd" });
    expect(mixed.body).toContain('var DOC = "a\\r\\nb\\r\\nc\\r\\nd";');
  });

  it('eol: "lf" canonicalises CRLF content to LF', async () => {
    const { body } = await fetchInstance({ eol: "lf", content: "a\r\nb" });
    expect(body).toContain('var DOC_EOL = "\\n";');
    expect(body).toContain('var DOC = "a\\nb";');
  });

  it("an unknown eol returns 500 naming it", async () => {
    const { status, body } = await fetchInstance({ eol: "cr", content: "a" });
    expect(status).toBe(500);
    expect(body).toContain('unknown eol "cr"');
  });
});

describe("preview server — the language of the controls", () => {
  it("is English, with no table, unless asked for", async () => {
    const { body } = await fetchInstance({ content: "a\n" });
    expect(body).toContain('<html lang="en">');
    expect(body).not.toContain("data-l10n");
  });

  it('lang: "ja" serves the shipped table as the host does', async () => {
    const { body } = await fetchInstance({ content: "a\n", lang: "ja" });
    expect(body).toContain('<html lang="ja">');
    expect(body).toMatch(/<div id="root" [^>]* data-l10n="[^"]*&quot;検索&quot;[^"]*"><\/div>/);
  });

  // The command line and the config file, as `pnpm preview` reads them.
  it.each([
    ["ja", [], "ja"],
    ["en", ["--lang", "ja"], "ja"],
    ["ja", ["--lang=en"], "en"],
  ])("config %s with %j serves %s", async (configured, flags, served) => {
    const dir = mkdtempSync(join(tmpdir(), "quoll-preview-"));
    try {
      const config = join(dir, "config.mjs");
      writeFileSync(config, `export default { content: "a", lang: "${configured}" };`);
      const { body } = await fetchFrom(parseArgs(["--config", config, ...flags]));
      expect(body).toContain(`<html lang="${served}">`);
      expect(body.includes("data-l10n=")).toBe(served === "ja");
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});

// The template is filled per request, and the document body is user content: it
// must reach DOC byte for byte whatever it contains. Two ways a chained
// string-replacement fill corrupts it: a `$` pattern in the inserted value is read
// as replacement syntax (`$&`, `$$`, `$\``, `$'`), and a token spelled in the body
// is substituted again by a later pass. Either one hands the webview a document
// that differs from the file — or a script that no longer parses.
describe("preview server — the document body reaches DOC verbatim", () => {
  const TOKENS = [
    "{{DOC_JSON}}",
    "{{DOC_EOL}}",
    "{{PROTOCOL_VERSION}}",
    "{{THEME_KIND}}",
    "{{THEME_VARS}}",
    "{{BODY_CLASS}}",
    "{{BODY_THEME_KIND}}",
    "{{LABEL}}",
    "{{VARIATION_CSS}}",
    "{{VARIATION_JS}}",
    "{{HTML_LANG}}",
    "{{ROOT_ATTRS}}",
  ];
  // LF-only on purpose, so the EOL canonicalisation leaves the bytes untouched.
  const content = ["# $& $$ $` $' $1 $<x>", ...TOKENS, "echo $'hi'", ""].join("\n");

  it("every $ pattern and every template token survives, and the seed script parses", async () => {
    const { status, body } = await fetchInstance({ content });

    expect(status).toBe(200);
    // jsStringLiteral's own `<` escape (the `$<x>` named-group pattern) is the
    // one expected difference from JSON.stringify.
    expect(body).toContain(`var DOC = ${JSON.stringify(content).replaceAll("<", "\\u003c")};`);
    expect(body).toContain('var DOC_EOL = "\\n";');
    expect(body).toContain('var THEME_KIND = "light";');

    // The inline (classic) script is the one the fill writes into; it must compile.
    const inline = body.match(/<script>([\s\S]*?)<\/script>/);
    expect(inline).not.toBeNull();
    expect(() => new Script(inline?.[1] ?? "")).not.toThrow();

    // An unknown {{NAME}} is left as written: the template's own header comment
    // spells one, and the fill must not blank it.
    expect(body).toContain("string-substitutes the {{TOKENS}} below");
  });

  it("variation label, CSS and JS are inserted verbatim too", async () => {
    // Each value carries $ patterns the old string replacement would expand. The
    // label and CSS also spell {{VARIATION_JS}}, which a LATER pass of the old
    // chained fill re-substituted; the JS spells {{DOC_JSON}}, an earlier token,
    // so it must come through untouched too. The label omits `$'` because
    // escapeHtml rewrites `'`, and its expected text applies escapeHtml's `&`
    // rewrite; the CSS and JS contain no `</`, so they are expected as written.
    const label = "lbl $& $$ $` {{VARIATION_JS}}";
    const css = "/* $& $$ $` $' {{VARIATION_JS}} */ .x { color: red; }";
    const js = "window.__v = `$& $$ $' {{DOC_JSON}}`;";
    const { status, body } = await fetchInstance({
      content: "# hi\n",
      variations: [{ label, css, js }],
    });

    expect(status).toBe(200);
    expect(body).toContain(`<title>Quoll preview — ${label.replaceAll("&", "&amp;")}</title>`);
    expect(body).toContain(
      `<div class="quoll-preview-chip">${label.replaceAll("&", "&amp;")}</div>`
    );
    expect(body).toContain(`<style id="variation">${css}</style>`);
    expect(body).toContain(js);
    const inline = body.match(/<script>([\s\S]*?)<\/script>/);
    expect(() => new Script(inline?.[1] ?? "")).not.toThrow();
  });
});

describe("preview page — text that the page keeps", () => {
  type KeptStorage = {
    length: number;
    key(index: number): string | null;
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
    removeItem(key: string): void;
  };

  it("stays in the page's memory, never in the browser's localStorage", async () => {
    const { body } = await fetchInstance({ content: "# hi\n" });
    const inline = body.match(/<script>([\s\S]*?)<\/script>/);
    const load = () => {
      const real = { setItem: vi.fn() };
      const window: Record<string, unknown> = { localStorage: real };
      new Script(inline?.[1] ?? "").runInNewContext({ window });
      return { real, storage: window.localStorage as KeptStorage };
    };
    const { real, storage } = load();
    storage.setItem("one", "text");
    storage.setItem("two", "text");
    storage.removeItem("one");
    expect(real.setItem).not.toHaveBeenCalled();
    expect([storage.length, storage.key(0), storage.key(1)]).toEqual([1, "two", null]);
    expect([storage.getItem("one"), storage.getItem("two")]).toEqual([null, "text"]);
    // A later preview finds nothing, so it has nothing to hand over and log.
    expect(load().storage.length).toBe(0);
  });
});

// Dev-only hardening (REV-20261203-13): the harness serves the working tree's
// bundle and fixtures, so it must stay on loopback like its two importers
// (visual-smoke / a11y-probe), and an error page must not hand out stack traces.
describe("preview server — loopback bind and a stack-free 500", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("an error 500 carries only the message; the full error goes to the terminal", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const { status, body } = await fetchInstance({ theme: "drak", content: "# hi\n" });

    expect(status).toBe(500);
    expect(logged).toHaveBeenCalledTimes(1);
    const err = logged.mock.calls[0]?.[0];
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).stack).toMatch(/\n\s+at /);
    expect(body).toBe(`Preview error: ${(err as Error).message}`);
    expect(body).toContain('unknown theme "drak"');
  });

  it("a render that throws after the config loads still answers a message-only 500", async () => {
    // A label whose coercion throws fails inside renderInstance — after loadConfig
    // succeeded, which is where a premature writeHead(200) used to sit.
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const label = {
      toString() {
        throw new Error("render boom");
      },
    };
    const { status, body } = await fetchInstance({ content: "# hi\n", variations: [{ label }] });

    expect(status).toBe(500);
    expect(body).toBe("Preview error: render boom");
    expect(logged).toHaveBeenCalledTimes(1);
  });

  it("the compare grid (/) also renders before its 200, so a render throw is a message-only 500", async () => {
    // Two variations route "/" to renderGrid; the second label throws while the grid
    // escapes it.
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const label = {
      toString() {
        throw new Error("grid boom");
      },
    };
    const { status, body } = await fetchInstance(
      { content: "# hi\n", variations: [{ label: "ok" }, { label }] },
      "/"
    );

    expect(status).toBe(500);
    expect(body).toBe("Preview error: grid boom");
    expect(logged).toHaveBeenCalledTimes(1);
  });

  it("listenPreview binds 127.0.0.1 on the first attempt", async () => {
    const server = createPreviewServer({ override: { content: "# hi\n" } });
    open = server;
    const port = await listenPreview(server, 0, 0);
    const address = server.address() as AddressInfo;
    expect(PREVIEW_HOST).toBe("127.0.0.1");
    expect(address.address).toBe("127.0.0.1");
    expect(port).toBe(address.port);
  });

  describe("listenPreview's retry contract, driven by a stubbed listen()", () => {
    // Deterministic: listen() never binds, it records the (port, host) asked for and
    // emits the scripted error on a later macrotask, as a real failed bind does (a
    // macrotask, not nextTick, so a runaway retry loop still lets the test time out).
    function stubListen(server: Server, code: string) {
      const calls: [unknown, unknown][] = [];
      vi.spyOn(server, "listen").mockImplementation(((port: unknown, host: unknown) => {
        calls.push([port, host]);
        setImmediate(() => server.emit("error", Object.assign(new Error(code), { code })));
        return server;
      }) as unknown as Server["listen"]);
      return calls;
    }

    it("steps exactly one port per collision on 127.0.0.1 and stops after the budget", async () => {
      const server = createPreviewServer({ override: { content: "# hi\n" } });
      const before = { e: server.listenerCount("error"), l: server.listenerCount("listening") };
      const calls = stubListen(server, "EADDRINUSE");

      await expect(listenPreview(server, 5000, 2)).rejects.toMatchObject({ code: "EADDRINUSE" });
      expect(calls).toEqual([
        [5000, "127.0.0.1"],
        [5001, "127.0.0.1"],
        [5002, "127.0.0.1"],
      ]);
      expect({ e: server.listenerCount("error"), l: server.listenerCount("listening") }).toEqual(
        before
      );
    });

    it("rejects an emitted non-EADDRINUSE error on the first attempt, with retries left", async () => {
      const server = createPreviewServer({ override: { content: "# hi\n" } });
      const before = { e: server.listenerCount("error"), l: server.listenerCount("listening") };
      const calls = stubListen(server, "EACCES");

      await expect(listenPreview(server, 5000, 10)).rejects.toMatchObject({ code: "EACCES" });
      expect(calls).toEqual([[5000, "127.0.0.1"]]);
      expect({ e: server.listenerCount("error"), l: server.listenerCount("listening") }).toEqual(
        before
      );
    });
  });

  describe("with a loopback port held busy", () => {
    let blocker: Server;
    let busy: number;

    beforeEach(async () => {
      blocker = createServer();
      await new Promise<void>((ready) => blocker.listen(0, "127.0.0.1", ready));
      busy = (blocker.address() as AddressInfo).port;
    });

    afterEach(async () => {
      await new Promise<void>((done) => blocker.close(() => done()));
    });

    const listenerCounts = (server: Server) => ({
      error: server.listenerCount("error"),
      listening: server.listenerCount("listening"),
    });

    it("retries on the same host and leaves no attempt listeners behind", async () => {
      const server = createPreviewServer({ override: { content: "# hi\n" } });
      open = server;
      const before = listenerCounts(server);
      // Snapshot the counts as each attempt calls listen(): exactly ONE attempt's
      // pair may be attached then. A failed attempt that kept its listening callback
      // would show up here on the retry, even though a later success could clean it.
      const atListen: ReturnType<typeof listenerCounts>[] = [];
      const realListen = server.listen.bind(server);
      vi.spyOn(server, "listen").mockImplementation(((...args: Parameters<Server["listen"]>) => {
        atListen.push(listenerCounts(server));
        return realListen(...args);
      }) as Server["listen"]);

      const port = await listenPreview(server, busy, 10);
      const address = server.address() as AddressInfo;
      expect(address.address).toBe("127.0.0.1");
      expect(port).toBe(address.port);
      expect(port).toBeGreaterThan(busy);
      expect(atListen.length).toBeGreaterThanOrEqual(2);
      for (const counts of atListen) {
        expect(counts).toEqual({ error: before.error + 1, listening: before.listening + 1 });
      }
      expect(listenerCounts(server)).toEqual(before);
    });

    it("rejects with EADDRINUSE once retries run out, leaving no listeners", async () => {
      const server = createPreviewServer({ override: { content: "# hi\n" } });
      const before = listenerCounts(server);
      await expect(listenPreview(server, busy, 0)).rejects.toMatchObject({ code: "EADDRINUSE" });
      expect(server.listening).toBe(false);
      expect(listenerCounts(server)).toEqual(before);
    });

    it("rejects a non-retryable listen error without retrying, leaving no listeners", async () => {
      const server = createPreviewServer({ override: { content: "# hi\n" } });
      const before = listenerCounts(server);
      // An out-of-range port makes listen() throw synchronously (ERR_SOCKET_BAD_PORT).
      await expect(listenPreview(server, 70000, 10)).rejects.toMatchObject({
        code: "ERR_SOCKET_BAD_PORT",
      });
      expect(server.listening).toBe(false);
      expect(listenerCounts(server)).toEqual(before);
    });
  });
});
