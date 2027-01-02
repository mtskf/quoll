// Zero-dependency real-Chromium preview harness for the Quoll webview.
//
// `pnpm preview [doc.md]` bundles the REAL webview (via the shipped esbuild
// config — no loader/define duplication), serves the exact dist/webview
// artifacts over http, and fills preview.template.html so a plain browser can
// boot the bundle. It exists because ESM `<script src>` will not load from
// file://, and because happy-dom cannot render CSS/widget layout — some bugs
// (e.g. proportional-font-measured indent) only show in a real browser.
//
// Node built-ins + esbuild only (the project's default-deny on new deps). See
// scripts/preview/README.md for usage; edit preview.config.mjs to add
// variations (refresh the browser — the config is re-read per request, so no
// restart is needed).

import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, extname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import esbuild from "esbuild";
import { createBuildConfigs } from "../../esbuild.config.mjs";
import { bodyThemeAttrs, THEME_KINDS, themeVarsCss } from "./vscode-theme-palettes.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "..", "..");
const distWebview = resolve(repoRoot, "dist", "webview");
const templatePath = resolve(__dirname, "preview.template.html");

// The wire protocol version the hand-rolled seed carries. serve.mjs cannot import
// the TS constant (src/shared/protocol.ts PROTOCOL_VERSION), so it is restated
// here and test/build/preview-server-theme.test.ts pins the two equal: a stale
// value makes the shell's boundary validator drop the seed WHOLE and the preview
// renders an empty editor with nothing but a console line to say why.
export const PREVIEW_PROTOCOL_VERSION = 4;

// The document EOL vocabulary a config may name, mapped to the wire separator
// (`DocumentMessage.eol`). `lf` / `crlf` rather than escape sequences so a config
// file never has to spell a raw `\r\n`.
const PREVIEW_EOLS = { lf: "\n", crlf: "\r\n" };

const DEFAULT_PORT = 4599;
const PORT_RETRIES = 10;
// Loopback only: the server hands out the working tree's bundle and any doc it
// is pointed at, so it must not be reachable from the LAN. Same host as the
// visual-smoke / a11y-probe importers, and the printed URL names it verbatim.
export const PREVIEW_HOST = "127.0.0.1";

// Exported for tests.
export function parseArgs(argv) {
  const opts = {
    port: DEFAULT_PORT,
    config: resolve(__dirname, "preview.config.mjs"),
    build: true,
    doc: null,
    lang: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const eq = arg.indexOf("=");
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    const inlineValue = eq === -1 ? null : arg.slice(eq + 1);
    const nextValue = () => inlineValue ?? argv[++i];
    if (flag === "--no-build") {
      opts.build = false;
    } else if (flag === "--port") {
      opts.port = Number(nextValue());
    } else if (flag === "--config") {
      opts.config = resolve(process.cwd(), nextValue());
    } else if (flag === "--lang") {
      opts.lang = nextValue();
    } else if (flag.startsWith("--")) {
      // Ignore unknown flags rather than crash the dev server.
    } else {
      // Positional [doc]: resolve against cwd (a natural CLI path), overriding
      // the config's repo-root-relative `doc` for this run only.
      opts.doc = resolve(process.cwd(), arg);
    }
  }
  return opts;
}

const CONTENT_TYPES = {
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
};

function contentType(filePath) {
  return CONTENT_TYPES[extname(filePath).toLowerCase()] ?? "application/octet-stream";
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

// Produce a JS string literal safe to embed inside a classic <script>. The
// `<` escape prevents a `</script>` in the markdown from closing the tag;
// U+2028/U+2029 are escaped for older-engine safety.
function jsStringLiteral(value) {
  return JSON.stringify(value)
    .replaceAll("<", "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

// The only breakout vector inside <style> is a literal `</style`. Escaping the
// slash keeps the CSS parser reading it identically (`\/` === `/`).
function escapeStyle(css) {
  return String(css).replace(/<\/(style)/gi, "<\\/$1");
}

// Same idea for the variation JS injected into the classic <script> body.
function escapeScript(js) {
  return String(js).replace(/<\/(script)/gi, "<\\/$1");
}

// Why the theme value is checked at all: the preview seeds the real webview via
// a hand-rolled `document` message, so its theme must be one the shell's boundary
// validator accepts — an unknown value would drop the seed WHOLE and render an
// empty editor. THEME_KINDS is imported (never hand-copied) from the palettes
// module, which test/build/theme-palettes.test.ts pins equal to protocol.ts:
// serve.mjs cannot import the TS wire enum directly, and that one hop is what
// keeps this vocabulary from drifting from the tables it selects.
//
// An ABSENT theme defaults (a config need not name one); a SUPPLIED unmapped
// theme throws. Clamping the latter to light IS the A11Y-08b failure — it sits
// upstream of the a11y probe's one fatal gate, which would then report a
// light-palette measurement under an hc-* label and exit 0. With a throw no page
// renders at all (createPreviewServer's per-request catch returns a 500 first),
// so there is no seed to drop; loadConfig re-imports the config per request, so
// fixing the typo and refreshing recovers without a restart.
function normaliseConfig(cfg) {
  const theme = cfg.theme ?? "light";
  if (!THEME_KINDS.includes(theme)) {
    throw new Error(
      `preview: unknown theme ${JSON.stringify(theme)} (known: ${THEME_KINDS.join(", ")})`
    );
  }
  const variations =
    Array.isArray(cfg.variations) && cfg.variations.length > 0
      ? cfg.variations
      : [{ label: "baseline", css: "" }];
  const raw = typeof cfg.content === "string" ? cfg.content : "";
  // The preview plays the HOST, so the seed must be a content/eol pair the host
  // could send. An explicit `eol` stands in for `TextDocument.eol` — it is how the
  // harness seeds a CRLF document with no line break, whose bytes carry no EOL
  // evidence. Absent, the EOL is read off the doc's bytes (a stand-in only; the
  // webview itself never infers it). Either way the content is canonicalised to
  // that EOL exactly as the host's `canonicalizeText` does. A SUPPLIED unknown
  // value throws, for the same reason as an unknown theme above.
  let eol;
  if (cfg.eol === undefined) {
    eol = raw.includes("\r\n") ? PREVIEW_EOLS.crlf : PREVIEW_EOLS.lf;
  } else if (Object.hasOwn(PREVIEW_EOLS, cfg.eol)) {
    eol = PREVIEW_EOLS[cfg.eol];
  } else {
    throw new Error(
      `preview: unknown eol ${JSON.stringify(cfg.eol)} (known: ${Object.keys(PREVIEW_EOLS).join(", ")})`
    );
  }
  const content = raw.replace(/\r\n|\r|\n/g, eol);
  return { theme, variations, content, eol, lang: cfg.lang ?? "en" };
}

// The page attributes the host writes for a translated page (webview-html.ts).
async function translationAttrs(lang) {
  if (lang === "en") {
    return { HTML_LANG: "en", ROOT_ATTRS: "" };
  }
  if (!/^[a-z-]+$/.test(lang)) {
    throw new Error(`preview: unknown lang ${JSON.stringify(lang)}`);
  }
  const table = await readFile(resolve(repoRoot, "l10n", `bundle.l10n.${lang}.json`), "utf8");
  return { HTML_LANG: lang, ROOT_ATTRS: ` data-l10n="${escapeHtml(table)}"` };
}

// Read the config FRESH each request (cache-busted dynamic import) so editing
// preview.config.mjs + refreshing the browser shows new variations without a
// server restart. Resolves the doc content (positional override > cfg.doc file
// > cfg.content inline). When `opts.override` is set (programmatic callers such
// as the visual-smoke harness), it short-circuits the file read so the doc +
// theme can be driven in-memory without a config file.
async function loadConfig(opts) {
  if (opts.override) {
    return normaliseConfig({ lang: opts.lang, ...opts.override });
  }
  const mod = await import(`${pathToFileURL(opts.config).href}?t=${Date.now()}`);
  const cfg = mod.default ?? {};

  // Positional override > cfg.doc file > cfg.content inline.
  let content = typeof cfg.content === "string" ? cfg.content : "";
  const docPath = opts.doc ?? (cfg.doc ? resolve(repoRoot, cfg.doc) : null);
  if (docPath) {
    content = await readFile(docPath, "utf8");
  }
  return normaliseConfig({ ...cfg, content, lang: opts.lang ?? cfg.lang });
}

async function renderInstance(cfg, index) {
  const variation = cfg.variations[index] ?? cfg.variations[0];
  const label = variation.label ?? `variation ${index}`;
  const template = await readFile(templatePath, "utf8");
  // Host-shaped <body> stamping: the real webview host sets the theme class +
  // data-vscode-theme-kind, and Quoll's stylesheet keeps compatibility selectors
  // for them. Both values come from a fixed switch over an already-validated
  // cfg.theme, so escapeHtml below is defence-in-depth — it keeps the attribute
  // injection safe if that switch ever gains a dynamic arm, not because these
  // literals need escaping today.
  const bodyAttrs = bodyThemeAttrs(cfg.theme);
  const values = {
    DOC_JSON: jsStringLiteral(cfg.content),
    DOC_EOL: jsStringLiteral(cfg.eol),
    PROTOCOL_VERSION: String(PREVIEW_PROTOCOL_VERSION),
    THEME_KIND: JSON.stringify(cfg.theme),
    THEME_VARS: escapeStyle(themeVarsCss(cfg.theme)),
    BODY_CLASS: escapeHtml(bodyAttrs.className),
    BODY_THEME_KIND: escapeHtml(bodyAttrs.dataThemeKind),
    LABEL: escapeHtml(label),
    VARIATION_CSS: escapeStyle(variation.css ?? ""),
    VARIATION_JS: escapeScript(variation.js ?? ""),
    ...(await translationAttrs(cfg.lang)),
  };
  // One pass over the template only, with a function replacement: a string
  // replacement would read `$&` / `$$` / `` $` `` / `$'` in the document as
  // replacement syntax, and chained passes would re-substitute a `{{TOKEN}}`
  // the document itself contains. Inserted values are never scanned again.
  return template.replace(/\{\{([A-Z_]+)\}\}/g, (token, name) =>
    Object.hasOwn(values, name) ? values[name] : token
  );
}

function renderGrid(cfg) {
  const cells = cfg.variations
    .map((variation, index) => {
      const label = escapeHtml(variation.label ?? `variation ${index}`);
      return `      <section class="panel">
        <header class="panel-title">${label}</header>
        <iframe src="/instance?v=${index}" title="${label}" loading="lazy"></iframe>
      </section>`;
    })
    .join("\n");
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>Quoll preview — ${cfg.variations.length} variations</title>
    <style>
      html,
      body {
        height: 100%;
        margin: 0;
      }
      body {
        background: #f5f5f5;
        font: 13px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      }
      .grid {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(440px, 1fr));
        gap: 12px;
        padding: 12px;
        box-sizing: border-box;
      }
      .panel {
        display: flex;
        flex-direction: column;
        height: 88vh;
        border: 1px solid #d4d4d4;
        border-radius: 6px;
        overflow: hidden;
        background: #ffffff;
      }
      .panel-title {
        padding: 6px 10px;
        font-weight: 600;
        color: #333;
        background: #ececec;
        border-bottom: 1px solid #d4d4d4;
      }
      iframe {
        flex: 1 1 auto;
        width: 100%;
        border: 0;
      }
    </style>
  </head>
  <body>
    <div class="grid">
${cells}
    </div>
  </body>
</html>
`;
}

async function serveStatic(res, pathname) {
  const rel = pathname.slice("/dist/webview/".length);
  const filePath = resolve(distWebview, rel);
  // Contain traversal above dist/webview/.
  if (filePath !== distWebview && !filePath.startsWith(`${distWebview}/`)) {
    res.writeHead(403, { "Content-Type": "text/plain" });
    res.end("Forbidden");
    return;
  }
  if (!existsSync(filePath)) {
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not found");
    return;
  }
  const body = await readFile(filePath);
  res.writeHead(200, { "Content-Type": contentType(filePath) });
  res.end(body);
}

// Returns an UNSTARTED http.Server. The `.listen()` call is the caller's job —
// it lives only inside the guarded `main()` below or in an explicit importer
// (the visual-smoke harness). Never bind a port at module top-level, so the
// entrypoint guard stays the sole gate against an accidental server on import.
export function createPreviewServer(opts) {
  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      const { pathname } = url;

      if (pathname === "/") {
        const cfg = await loadConfig(opts);
        if (cfg.variations.length > 1) {
          const html = renderGrid(cfg);
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(html);
        } else {
          res.writeHead(302, { Location: "/instance?v=0" });
          res.end();
        }
        return;
      }

      if (pathname === "/instance") {
        const cfg = await loadConfig(opts);
        const raw = Number(url.searchParams.get("v"));
        const index = Number.isInteger(raw)
          ? Math.min(Math.max(raw, 0), cfg.variations.length - 1)
          : 0;
        // Render BEFORE writeHead: a throw after the 200 is on the wire would make
        // the catch's writeHead(500) itself throw ERR_HTTP_HEADERS_SENT.
        const html = await renderInstance(cfg, index);
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(html);
        return;
      }

      if (pathname.startsWith("/dist/webview/")) {
        await serveStatic(res, pathname);
        return;
      }

      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("Not found");
    } catch (err) {
      // The stack goes to the terminal that started the server, never to the
      // client: the page shows only the message (e.g. `unknown theme "drak"`).
      console.error(err);
      res.writeHead(500, { "Content-Type": "text/plain" });
      res.end(`Preview error: ${err instanceof Error ? err.message : String(err)}`);
    }
  });
}

// Listen on PREVIEW_HOST, stepping to the next port on EADDRINUSE (every retry on
// the same host). Resolves with the bound port; rejects on any other error or once
// the retries run out. Each attempt removes BOTH of its listeners whichever way it
// ends, so retries never pile stale callbacks onto the server.
export function listenPreview(server, port, retriesLeft) {
  return new Promise((resolvePort, reject) => {
    const detach = () => {
      server.off("error", onError);
      server.off("listening", onListening);
    };
    function onListening() {
      detach();
      resolvePort(server.address().port);
    }
    function onError(err) {
      detach();
      if (err.code === "EADDRINUSE" && retriesLeft > 0) {
        listenPreview(server, port + 1, retriesLeft - 1).then(resolvePort, reject);
      } else {
        reject(err);
      }
    }
    server.on("error", onError);
    server.on("listening", onListening);
    try {
      server.listen(port, PREVIEW_HOST);
    } catch (err) {
      detach();
      reject(err);
    }
  });
}

// Bundle the REAL webview via the shipped esbuild config (no loader/define
// duplication), so importers (the visual-smoke harness) get a byte-faithful
// dist/webview without shelling out to `pnpm build`.
export async function buildWebviewBundle() {
  const { webviewConfig } = createBuildConfigs({ production: false });
  await esbuild.build(webviewConfig);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));

  if (opts.build) {
    await buildWebviewBundle();
  } else if (!existsSync(resolve(distWebview, "index.js"))) {
    console.error(
      "[preview] --no-build set but dist/webview/index.js is missing; build once first."
    );
    process.exit(1);
  }

  const port = await listenPreview(createPreviewServer(opts), opts.port, PORT_RETRIES);
  console.log(`\n  Quoll preview → http://${PREVIEW_HOST}:${port}/\n`);
}

// Entrypoint guard: only start a server when run directly (`pnpm preview` /
// `node scripts/preview/serve.mjs`), NOT when imported by the visual-smoke
// harness. Pair with the "no top-level .listen()" invariant on createPreviewServer.
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
