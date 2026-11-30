import {
  type Completion,
  type CompletionResult,
  type CompletionSource,
  closeCompletion,
  pickedCompletion,
  startCompletion,
} from "@codemirror/autocomplete";
import { isolateHistory } from "@codemirror/commands";
import { EditorSelection, type EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { renderSafeUrl } from "../../markdown/url-allowlist.js";
import { decodeMarkdownDestination } from "../../markdown/url-decode.js";
import { IMAGE_EXTENSIONS_BY_KIND } from "../../shared/image-extensions.js";
import {
  type DirectoryEntry,
  MAX_HREF_LENGTH,
  PROTOCOL_VERSION,
  type WebviewToHost,
} from "../../shared/protocol.js";
import { safePostMessage } from "../safe-post-message.js";
import { quollResourceBaseUri, resolveAgainstBase } from "./image/resource-base.js";
import { linkAtDestination, linkCompletionTree } from "./link-anchor-completion.js";
import { linkDestination } from "./link-resolve.js";
import { classifyLinkTarget } from "./link-target.js";

const IMAGE_EXTENSIONS = new Set<string>(Object.values(IMAGE_EXTENSIONS_BY_KIND).flat());
const LISTING_TIMEOUT_MS = 2000;

function percentDecode(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

function encodeName(name: string): string {
  // Escape ampersands too, so Markdown cannot decode a literal entity in a name.
  return name.replace(
    // biome-ignore lint/suspicious/noControlCharactersInRegex: Encode control bytes along with Markdown and URL delimiters.
    /[ %&#()<>?\\[\]`\u0000-\u001f\u007f]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`
  );
}

function canResolveImagePath(href: string, base: string): boolean {
  const safe = renderSafeUrl(href);
  return safe.kind === "safe" && resolveAgainstBase(safe.url, base, false) !== null;
}

function pathAt(state: EditorState, pos: number) {
  if (state.readOnly) {
    return null;
  }
  const line = state.doc.lineAt(pos);
  const match = /\]\(([^ \t\r\n#<>()]*)$/.exec(state.sliceDoc(line.from, pos));
  if (match === null) {
    return null;
  }

  const start = line.from + match.index + 2;
  const tree = linkCompletionTree(state, line.to);
  const link = linkAtDestination(tree, start);
  if (!link) {
    return null;
  }
  const destination = linkDestination(link, state.doc);
  if (destination && (destination.from !== start || pos > destination.to)) {
    return null;
  }

  const lineTail = state.sliceDoc(pos, line.to);
  let destinationEnd =
    destination?.to ?? pos + (lineTail.match(/^[^ \t\r\n<>()]*/)?.[0].length ?? 0);
  // In an unfinished link, formatting delimiters can follow the destination.
  tree.iterate({
    from: pos,
    to: destinationEnd,
    enter(node) {
      if (node.from >= destinationEnd) {
        return false;
      }
      if (node.from >= pos && node.name.endsWith("Mark")) {
        destinationEnd = node.from;
        return false;
      }
    },
  });

  const rawPath = state.sliceDoc(start, destinationEnd);
  const decodedPath = decodeMarkdownDestination(rawPath);
  const prefix = decodeMarkdownDestination(match[1]);
  const path = destination ? decodedPath : prefix;
  // Use the click gate on a nonempty prefix. A fragment is owned by PR1.
  if (
    /^[<#/]/.test(rawPath) ||
    prefix.includes("#") ||
    /%2f/i.test(rawPath) ||
    (path !== "" && classifyLinkTarget(path).kind !== "workspace")
  ) {
    return null;
  }

  const from = start + match[1].lastIndexOf("/") + 1;
  const encodedDir = decodeMarkdownDestination(state.sliceDoc(start, from));
  const dir = percentDecode(encodedDir);
  if (dir.length > MAX_HREF_LENGTH || (dir !== "" && !dir.endsWith("/"))) {
    return null;
  }
  const imageBase = link.name === "Image" ? state.facet(quollResourceBaseUri) : null;
  if (
    imageBase !== null &&
    (decodedPath.includes("?") || !canResolveImagePath(encodedDir || "./", imageBase))
  ) {
    return null;
  }

  const tail = state.sliceDoc(pos, destinationEnd);
  const end = pos + (tail.match(/^[^/#]*/)?.[0].length ?? 0);
  const rawSuffix = state.sliceDoc(end, destinationEnd);
  const hasPathSuffix = rawSuffix.startsWith("/");
  // A directory insertion supplies its own slash before the remaining path.
  const suffix = decodeMarkdownDestination(rawSuffix).slice(hasPathSuffix ? 1 : 0);
  return { start, from, end, hasPathSuffix, suffix, encodedDir, dir, imageBase };
}

type Path = NonNullable<ReturnType<typeof pathAt>>;
type Listing = Pick<Path, "dir" | "imageBase">;

function applyPath(
  view: EditorView,
  completion: Completion,
  from: number,
  entry: DirectoryEntry,
  listing: Listing
) {
  const { state } = view;
  const current = pathAt(state, state.selection.main.head);
  if (
    current?.from !== from ||
    current.dir !== listing.dir ||
    current.imageBase !== listing.imageBase
  ) {
    closeCompletion(view);
    return;
  }

  const directory = entry.kind === "directory";
  const insert = encodeName(entry.name) + (directory ? "/" : "");
  if (!canInsert(current, entry, insert)) {
    closeCompletion(view);
    return;
  }

  const to = current.end + (directory && current.hasPathSuffix ? 1 : 0);
  const changes = state.changes({ from, to, insert });
  const { ranges, mainIndex } = state.selection;
  view.dispatch({
    changes,
    selection: EditorSelection.create(
      ranges.map((range, index) =>
        index === mainIndex ? EditorSelection.cursor(from + insert.length) : range.map(changes)
      ),
      mainIndex
    ),
    userEvent: "input.complete",
    annotations: [pickedCompletion.of(completion), isolateHistory.of("full")],
    scrollIntoView: true,
  });
  if (directory) {
    startCompletion(view);
  }
}

function canInsert(path: Path, entry: DirectoryEntry, encodedName: string): boolean {
  const directory = entry.kind === "directory";
  if (!directory && path.hasPathSuffix) {
    return false;
  }
  if (path.imageBase !== null && !directory) {
    const name = entry.name.toLowerCase();
    const dot = name.lastIndexOf(".");
    if (dot < 0 || !IMAGE_EXTENSIONS.has(name.slice(dot + 1))) {
      return false;
    }
  }
  const href = path.encodedDir + encodedName;
  const expected = path.dir + entry.name + (directory ? "/" : "");
  // A malformed escape in the typed directory forces the click path to keep
  // every percent escape raw. Only offer names that still round-trip.
  return (
    percentDecode(href) === expected &&
    classifyLinkTarget(href).kind === "workspace" &&
    (path.imageBase === null || canResolveImagePath(href + path.suffix, path.imageBase))
  );
}

function listingResult(
  entries: DirectoryEntry[],
  path: Path,
  state: EditorState,
  pos: number
): CompletionResult {
  const basename = percentDecode(decodeMarkdownDestination(state.sliceDoc(path.from, pos)));
  const prefix = basename.toLowerCase();
  const options: Completion[] = [];
  for (const entry of entries) {
    const directory = entry.kind === "directory";
    if (
      !entry.name.toLowerCase().startsWith(prefix) ||
      !canInsert(path, entry, encodeName(entry.name) + (directory ? "/" : ""))
    ) {
      continue;
    }
    options.push({
      label: entry.name + (directory ? "/" : ""),
      type: directory ? "folder" : "file",
      apply: (view, completion, from) => applyPath(view, completion, from, entry, path),
    });
  }
  return {
    from: path.from,
    options,
    // Preserve host order and refilter the same listing as the basename changes.
    filter: false,
    update(_result, _from, _to, context) {
      const current = pathAt(context.state, context.pos);
      return current?.dir === path.dir && current.imageBase === path.imageBase
        ? listingResult(entries, current, context.state, context.pos)
        : null;
    },
  };
}

export function createLinkPathCompletion(post: (message: WebviewToHost) => void) {
  const nonce = crypto.randomUUID();
  let counter = 0;
  const pending = new Map<
    string,
    { path: Listing; finish: (entries: DirectoryEntry[] | null) => void }
  >();
  // CodeMirror drops its result when no options match. Hold the last listing
  // so further basename edits still filter locally after the tooltip closes.
  let last: (Listing & { start: number; entries: DirectoryEntry[] }) | undefined;
  function resolve(requestId: string, entries: DirectoryEntry[] | null): boolean {
    const request = pending.get(requestId);
    if (!request) {
      return false;
    }
    pending.delete(requestId);
    request.finish(entries);
    return true;
  }
  function cancelPending() {
    for (const requestId of pending.keys()) {
      resolve(requestId, null);
    }
  }
  const source: CompletionSource = async (context) => {
    if (context.aborted) {
      return null;
    }
    const sequence = ++counter;
    cancelPending();
    const path = pathAt(context.state, context.pos);
    if (path === null) {
      last = undefined;
      return null;
    }
    if (
      !context.explicit &&
      last?.start === path.start &&
      last.dir === path.dir &&
      last.imageBase === path.imageBase
    ) {
      return listingResult(last.entries, path, context.state, context.pos);
    }
    last = undefined;

    const requestId = `${nonce}-${sequence}`;
    const entries = await new Promise<DirectoryEntry[] | null>((finish) => {
      const cancel = () => {
        resolve(requestId, null);
      };
      const timer = setTimeout(cancel, LISTING_TIMEOUT_MS);
      pending.set(requestId, {
        path,
        finish(result) {
          clearTimeout(timer);
          finish(result);
        },
      });
      context.addEventListener("abort", cancel);
      if (
        !safePostMessage(
          { postMessage: post },
          { protocol: PROTOCOL_VERSION, type: "list-directory", requestId, dir: path.dir },
          "list-directory"
        )
      ) {
        cancel();
      }
    });

    if (entries === null || context.aborted || sequence !== counter) {
      return null;
    }
    last = { start: path.start, dir: path.dir, imageBase: path.imageBase, entries };
    return listingResult(entries, path, context.state, context.pos);
  };
  return {
    source,
    resolve,
    // CM keeps a running query through regular typing so its result can be
    // reused. Settle it early on a directory change so CM can query the new
    // segment immediately, even if the earlier host reply is still in flight.
    onUpdate: EditorView.updateListener.of(({ docChanged, state }) => {
      if ((docChanged || state.readOnly) && pending.size > 0) {
        const current = pathAt(state, state.selection.main.head);
        for (const [requestId, { path }] of pending) {
          if (current?.dir !== path.dir || current.imageBase !== path.imageBase) {
            resolve(requestId, []);
          }
        }
      }
    }),
    dispose() {
      counter++;
      cancelPending();
      last = undefined;
    },
  };
}
