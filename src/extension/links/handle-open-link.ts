// Host-side gate for webview "open-link" requests. Dependencies are injected
// for unit tests, mirroring src/extension/links/handle-open-external.ts.
//
// The webview owns NO path: it posts only the decoded relative destination
// string (post decodeMarkdownDestination). This handler re-derives everything
// and NEVER trusts it — see the plan's "Threat model" section for the encoded-
// segment, symlink, scheme-parity, case-sensitivity, and disposed-panel
// rationale. In order it:
//   - re-applies isAllowedUrl (rejects C0/DEL + protocol-relative //host — the
//     SAME host-side re-validation handle-open-external.ts applies),
//   - strips a trailing #fragment on the ENCODED form (a literal `#` in a name
//     is `%23`, so URL-structural splitting must precede decode),
//   - percent-decodes the destination ONCE (so `my%20notes.md` opens the real
//     space-named file; malformed escapes fall back to the raw form), then
//     re-applies isAllowedUrl to the DECODED form,
//   - rejects schemes, absolute paths, and backslashes on the decoded path,
//   - resolves the remainder against THIS document's directory (host owns
//     document.uri),
//   - requires the resolved target to be inside a workspace folder OR (no
//     workspace / escaped) inside the document's own directory subtree —
//     the lexical check uses the decoded target, then file URIs are checked
//     against the real path of the workspace folder or document directory,
//   - routes a .md target to Quoll and checks that every other target is an
//     accessible regular file before opening it in VS Code's default editor.
//
// Which rejections the user hears about, and why: every STRUCTURAL gate below
// (allowlist, empty path, scheme, absolute/backslash) is mirrored webview-side
// — by relativeWorkspaceTarget, plus classifyLinkTarget, which dispatches a
// scheme-bearing destination down the open-external path before
// relativeWorkspaceTarget ever sees it (that shape difference, same verdict, is
// written up in test/fixtures/open-link-destinations.ts). A destination those
// gates refuse is never posted as an `open-link` AT ALL, so reaching one of
// those arms means the two copies of the cascade have DRIFTED (build mismatch,
// one-sided change, forged poster) — not that a user clicked something. Those
// stay log-only, like handle-open-external.ts; a toast there would address a
// user who never clicked. CONTAINMENT and FILE AVAILABILITY (non-`.md` targets
// only) are the gates the webview provably cannot run (it owns no path), so
// their refusals are normal, reachable outcomes of activating a real link —
// and they toast, because there the silence is the bug rather than the
// posture. See the containment arm below.
//
// `.md` is NOT a structural gate: it is the routing decision taken after
// containment — `.md` opens in Quoll, anything else opens in VS Code's default
// editor for its type, like the built-in Markdown preview's `vscode.open`.
// The `.md` arm deliberately skips the stat (unchanged behaviour: a missing
// `.md` surfaces the open-failure toast via openWith). The default-editor arm
// stats first because VS Code's text editor would offer "Create File" for a
// missing target and custom editors fail in their own ways.

import type { Uri } from "vscode";
import { isAllowedUrl } from "../../markdown/url-allowlist.js";
import type { RealContainment } from "./real-containment.js";
import { isWithinDir } from "./within-dir.js";

/** User-facing toast when a resolved, in-scope target still fails to open
 *  (either editor command rejects/throws). Mirrors OPEN_EXTERNAL_FAILURE_MESSAGE. */
const OPEN_LINK_FAILURE_MESSAGE =
  "Quoll: couldn't open the linked file. See the extension host log for details.";

/** User-facing toast when a well-formed relative link resolves OUTSIDE
 *  both the workspace and the document's own directory subtree.
 *
 *  Deliberately says only that the destination is out of scope: it is silent on
 *  whether anything exists there, so it cannot be used to probe the filesystem
 *  outside the workspace. That preserves this module's "refuse without
 *  confirming the escape" posture while still telling the user their click was
 *  seen and declined. Names no path (the destination is untrusted
 *  webview-supplied text; echoing it back into a toast would render attacker-
 *  chosen content in host chrome — the log line carries the sanitised preview
 *  instead). */
const OPEN_LINK_OUT_OF_SCOPE_MESSAGE =
  "Quoll: that link points outside this workspace and the document's folder — it wasn't opened.";

/** Path-free toast shared by missing, inaccessible, and non-regular targets. */
const OPEN_LINK_UNAVAILABLE_MESSAGE = "Quoll couldn't find an accessible file for this link.";

/** Sanitize an untrusted href for logging (C0/DEL → '?', truncate). Mirrors
 *  handle-open-external.ts's sanitizeForLog. */
function sanitizeForLog(href: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional — sanitising untrusted control bytes for logging.
  return href.replace(/[\u0000-\u001f\u007f]/g, "?").slice(0, 64);
}

export type HandleOpenLinkDeps = {
  /** THIS document's Uri — the host owns it; the webview never sends a path. */
  documentUri: Uri;
  /** `Uri.joinPath` binding (or a test stub). Normalizes `.`/`..` segments. */
  joinPath: (base: Uri, ...segments: string[]) => Uri;
  /** `workspace.getWorkspaceFolder(uri)?.uri` (or a test stub). */
  workspaceFolderOf: (uri: Uri) => Uri | undefined;
  realContainment: (targetPath: string, rootPath: string) => Promise<RealContainment>;
  isDisposed: () => boolean;
  /** Production: `(uri) => openInQuollEditor(uri, QuollEditorPanel.viewType)`.
   *  The viewType is bound by the caller so this module never names it. */
  openWith: (uri: Uri) => Thenable<unknown>;
  /** Production: default-editor.ts isRegularFile (`workspace.fs.stat`, File
   *  bit). Consulted for non-`.md` targets only, after containment. */
  isRegularFile: (uri: Uri) => Thenable<boolean>;
  /** Production: default-editor.ts openInDefaultEditor (`vscode.open`). May
   *  land in another extension's custom editor — Explorer-click parity
   *  (LEARNING.md "Security", 2026-11-30). */
  openDefault: (uri: Uri) => Thenable<unknown>;
  /** The panel's hoisted showError closure (harness-recorded and rejection-safe). */
  showError: (message: string) => void;
};

/** Gate-and-dispatch an "open-link" request. Caller is
 *  QuollEditorPanel.handleInbound; `href` is the already-decoded relative
 *  destination string the webview sent (post decodeMarkdownDestination). */
export async function handleOpenLink(href: string, deps: HandleOpenLinkDeps): Promise<void> {
  try {
    // 1. Host re-validation (C0/DEL, protocol-relative, disallowed scheme).
    if (!isAllowedUrl(href)) {
      console.warn("[quoll] open-link rejected: URL not in allowlist", {
        hrefPreview: sanitizeForLog(href),
      });
      return;
    }

    const hashIdx = href.indexOf("#");
    const encodedPath = hashIdx >= 0 ? href.slice(0, hashIdx) : href;

    if (encodedPath.length === 0) {
      console.warn("[quoll] open-link dropped: empty path (fragment-only)", {
        hrefPreview: sanitizeForLog(href),
      });
      return;
    }

    // Percent-decode ONCE so the standard `[notes](my%20notes.md)` form (what VS
    // Code preview / GitHub / Obsidian emit) resolves to the real space-named
    // file rather than a literal `%20`-named one. decodeURIComponent throws on a
    // malformed escape (e.g. `50%off.md`) — fall back to the raw form so such a
    // link still opens its literal-named file (no regression). decodeURIComponent
    // is all-or-nothing, so a path mixing a valid and an invalid escape
    // (`sub%20dir/50%off.md`) decodes to neither (whole-string fallback to raw),
    // which merely surfaces the existing not-found toast — no security impact.
    // Every structural guard below AND the containment check run on the DECODED
    // path, so a decoded `../` traversal (`..%2f..%2f…`) resolves outside scope
    // and is rejected by containment — decoding does not reopen the traversal hole.
    let pathPart: string;
    try {
      pathPart = decodeURIComponent(encodedPath);
    } catch {
      pathPart = encodedPath;
    }

    // Re-apply the allowlist to the decoded form: catches C0/DEL bytes and
    // protocol-relative `//host` that were hidden behind percent-escapes
    // (`%01`, `%2f%2f…`) in the raw href.
    if (!isAllowedUrl(pathPart)) {
      console.warn("[quoll] open-link rejected: decoded path not in allowlist", {
        hrefPreview: sanitizeForLog(href),
      });
      return;
    }
    if (/^[a-z][a-z0-9+.-]*:/i.test(pathPart)) {
      // isAllowedUrl accepts mailto:/http: — but open-link targets are schemeless.
      console.warn("[quoll] open-link dropped: destination has a scheme", {
        hrefPreview: sanitizeForLog(href),
      });
      return;
    }
    if (pathPart.startsWith("/") || pathPart.includes("\\")) {
      // Reject absolute `/…` and ANY backslash: markdown paths use `/`, and a `\`
      // is normalized as a separator by real Uri.joinPath (Windows) but not by the
      // test stub — rejecting it makes separator semantics moot for containment.
      console.warn("[quoll] open-link dropped: absolute path or backslash", {
        hrefPreview: sanitizeForLog(href),
      });
      return;
    }
    const dir = deps.joinPath(deps.documentUri, "..");
    const target = deps.joinPath(dir, pathPart);

    // Fail-closed containment: inside a workspace folder, OR (no workspace /
    // escaped the workspace) inside the document's own directory subtree.
    //
    // Containment runs on the DECODED, resolved `target`, so it is authoritative
    // regardless of encoding. A decoded `../` traversal (`..%2f..%2fx.md` →
    // `../../x.md`) resolves OUTSIDE `dir`/workspace and is rejected here —
    // decoding before the join does not reopen the traversal hole, because the
    // boundary is asserted on the resolved target, not on the raw string.
    //
    // A REACHABLE REJECTION THAT TOASTS — see this module's header for why. The
    // webview has already promised the click (pointer cursor) and consumed it
    // (preventDefault, which eats the caret move) by the time the host sees the
    // escape, so a log-only drop would produce NOTHING the user can perceive.
    // The toast is the smaller half of a design fork:
    //
    //   toast (chosen)  — one host-side string, no wire change. Tells the user
    //     both THAT the click was declined and WHY.
    //   `open-link-rejected` channel (declined) — a new host→webview message plus
    //     validator, reducer arm, per-click pending state webview-side, and a
    //     re-clamp of the stashed position against a document that may have moved
    //     on. It buys back the suppressed caret move, but a caret landing in the
    //     link text a round-trip later communicates no REASON, so the toast would
    //     be wanted anyway. Left undone deliberately; revisit only if the caret
    //     loss (not the silence) is what users report.
    //
    // Containment runs BEFORE the availability stat, so an escaping path is
    // refused without probing whether anything exists there. The message is
    // generic on purpose — see OPEN_LINK_OUT_OF_SCOPE_MESSAGE.
    const workspaceFolder = deps.workspaceFolderOf(target);
    let outside = workspaceFolder === undefined && !isWithinDir(target, dir);
    // True when the realpath check vouched only for an existing ANCESTOR
    // (`missing`), never for the target itself. The `.md` arm ignores it
    // (unchanged behaviour); the default-editor arm must not stat-then-open such
    // a target, because a file appearing between the two checks would be opened
    // with a referent whose real path was never checked.
    let realPathUnverified = false;
    if (!outside && target.scheme === "file") {
      // A symlink into another workspace folder is refused unless the
      // document's real directory contains its referent.
      const roots = [workspaceFolder, dir].filter((root) => root !== undefined);
      const verdicts = await Promise.all(
        roots.map((root) => deps.realContainment(target.fsPath, root.fsPath))
      );
      if (deps.isDisposed()) {
        return;
      }
      outside = verdicts.every((verdict) => verdict === "outside");
      realPathUnverified = !verdicts.includes("inside");
    }
    if (outside) {
      console.warn("[quoll] open-link dropped: target outside workspace/document dir", {
        hrefPreview: sanitizeForLog(href),
      });
      deps.showError(OPEN_LINK_OUT_OF_SCOPE_MESSAGE);
      return;
    }

    // A link spelled as `.md` keeps the pre-existing Quoll route with no stat.
    if (/\.md$/i.test(pathPart)) {
      await deps.openWith(target);
      return;
    }

    const available = !realPathUnverified && (await deps.isRegularFile(target));
    if (deps.isDisposed()) {
      return;
    }
    if (!available) {
      console.warn("[quoll] open-link dropped: target is not an accessible regular file");
      deps.showError(OPEN_LINK_UNAVAILABLE_MESSAGE);
      return;
    }
    // Pick the editor from the RESOLVED target: `./other.md/.` normalises to
    // `other.md`, a regular Markdown file that belongs in Quoll, not the
    // default editor.
    await (/\.md$/i.test(target.path) ? deps.openWith(target) : deps.openDefault(target));
  } catch (err) {
    console.error("[quoll] open-link failed", err);
    if (!deps.isDisposed()) {
      deps.showError(OPEN_LINK_FAILURE_MESSAGE);
    }
  }
}
