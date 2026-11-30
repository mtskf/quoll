// @vitest-environment happy-dom
import {
  acceptCompletion,
  CompletionContext,
  completionStatus,
  currentCompletions,
  pickedCompletion,
  selectedCompletion,
  startCompletion,
} from "@codemirror/autocomplete";
import { history, undo } from "@codemirror/commands";
import { syntaxTree } from "@codemirror/language";
import { Compartment, EditorState, StateEffect } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { expect, it, vi } from "vitest";
import { decodeMarkdownDestination } from "../../src/markdown/url-decode.js";
import {
  type DirectoryEntry,
  type ListDirectoryMessage,
  MAX_HREF_LENGTH,
  PROTOCOL_VERSION,
} from "../../src/shared/protocol.js";
import { quollResourceBaseUri } from "../../src/webview/cm/image/resource-base.js";
import { quollLinkCompletion } from "../../src/webview/cm/link-anchor-completion.js";
import { createLinkPathCompletion } from "../../src/webview/cm/link-path-completion.js";
import { classifyLinkTarget } from "../../src/webview/cm/link-target.js";
import { quollMarkdownLanguage } from "../../src/webview/cm/markdown.js";
import { renderCellInline } from "../../src/webview/cm/table/cell-render.js";
import { subscribeToHost } from "../../src/webview/host.js";
import { settledView } from "./helpers/settled-view.js";

const resourceBaseUrl = "https://webview.example/ws/notes/doc.md";
const resourceBase = quollResourceBaseUri.of(resourceBaseUrl);

function setup(onRequest?: (message: ListDirectoryMessage) => void) {
  const requests: ListDirectoryMessage[] = [];
  const transport = createLinkPathCompletion((message) => {
    if (message.type === "list-directory") {
      requests.push(message);
      onRequest?.(message);
    }
  });
  return {
    ...transport,
    requests,
    query(doc: string, readOnly = false, pos = doc.length) {
      const state = EditorState.create({
        doc,
        extensions: [quollMarkdownLanguage(), resourceBase, EditorState.readOnly.of(readOnly)],
      });
      return transport.source(new CompletionContext(state, pos, false));
    },
    reply(entries: DirectoryEntry[]) {
      const latest = requests.at(-1);
      expect(latest).toBeDefined();
      if (latest) {
        expect(transport.resolve(latest.requestId, entries)).toBe(true);
      }
    },
  };
}

const directory: DirectoryEntry = { name: "assets", kind: "directory" };
const image: DirectoryEntry = { name: "picture.JPEG", kind: "file" };
const textFile: DirectoryEntry = { name: "prose.md", kind: "file" };

it.each([
  ["[x](", ["assets/", "picture.JPEG", "prose.md"]],
  ["![](", ["assets/", "picture.JPEG"]],
])("completes the unfinished destination %j", async (doc, labels) => {
  const completion = setup();
  const pending = completion.query(doc);
  expect(completion.requests.map(({ dir }) => dir)).toEqual([""]);
  completion.reply([directory, image, textFile]);
  const result = await pending;
  expect(result?.from).toBe(doc.length);
  expect(result?.options.map(({ label }) => label)).toEqual(labels);
});

it("allows image completion in a document subfolder but blocks sibling folders", async () => {
  const completion = setup();
  const inside = completion.query("![](assets/pi");
  expect(completion.requests.map(({ dir }) => dir)).toEqual(["assets/"]);
  completion.reply([image, textFile]);
  expect((await inside)?.options.map(({ label }) => label)).toEqual([image.name]);

  const outside = completion.query("![](../assets/pi");
  if (completion.requests.length > 1) {
    completion.reply([image]);
  }
  expect((await outside)?.options.map(({ label }) => label) ?? []).toEqual([]);
  expect(completion.requests.map(({ dir }) => dir)).toEqual(["assets/"]);
});

it.each([
  "![](assets?draft/pi|)",
  "![](pr|o/picture.JPEG?draft)",
  "[x](pr|ojects%2Freadme.md)",
  "[x](projects%2fpr|)",
  "[x](pr|ojects/sub%2freadme.md",
])("makes no request for a query delimiter or encoded separator in %j", async (marked) => {
  const completion = setup();
  try {
    const pending = completion.query(marked.replace("|", ""), false, marked.indexOf("|"));
    expect(completion.requests).toHaveLength(0);
    expect(await pending).toBeNull();
  } finally {
    completion.dispose();
  }
});

it.each([
  "![](&space;assets/pi|)",
  "[x](pr|ojects&sol;readme.md)",
  "[x](pr|ose\\.md)",
  "[x](pr|ose\u00a0notes.md)",
  "[x](pr|ose.md#part&sol;two)",
])("makes no request for non-plain destination source in %j", async (marked) => {
  const completion = setup();
  try {
    const pending = completion.query(marked.replace("|", ""), false, marked.indexOf("|"));
    expect(completion.requests).toHaveLength(0);
    expect(await pending).toBeNull();
  } finally {
    completion.dispose();
  }
});

it("offers nothing for a path with an empty segment", async () => {
  const completion = setup();
  try {
    const pending = completion.query("![](assets//../pi)", false, "![](assets//../pi".length);
    expect(completion.requests).toHaveLength(0);
    expect(await pending).toBeNull();
  } finally {
    completion.dispose();
  }
});

it.each([")", ""])("checks the preserved image suffix with closing text %j", async (close) => {
  const completion = setup();
  try {
    const pending = completion.query(
      `![](pro/../../assets/picture.JPEG${close}`,
      false,
      "![](pr".length
    );
    expect(completion.requests.map(({ dir }) => dir)).toEqual([""]);
    completion.reply([{ name: "proposals", kind: "directory" }]);
    expect((await pending)?.options).toEqual([]);
  } finally {
    completion.dispose();
  }
});

it.each([
  "see [x] (#",
  "see [x](#",
  "see [x](x:",
  "see [x](https://foo",
  "see [x](/a",
  "see [x](<a",
  "see [x](%2Fetc",
  "```md\n[x](",
])("makes no request for %j", async (doc) => {
  const completion = setup();
  expect(await completion.query(doc)).toBeNull();
  expect(completion.requests).toHaveLength(0);
});

it("makes no request inside a code span", async () => {
  const completion = setup();
  const text = "see `[x](`";
  expect(await completion.query(text, false, text.length - 1)).toBeNull();
  expect(completion.requests).toHaveLength(0);
});

it("makes no request in a read-only document", async () => {
  const completion = setup();
  expect(await completion.query("[x](", true)).toBeNull();
  expect(completion.requests).toHaveLength(0);
});

it.each([
  ["sub%20dir/", "sub dir/"],
  ["literal%2523/", "literal%23/"],
])("decodes the typed directory %j once", async (raw, dir) => {
  const completion = setup();
  const pending = completion.query(`[x](${raw}`);
  expect(completion.requests.map((request) => request.dir)).toEqual([dir]);
  completion.reply([textFile, { name: "literal #.md", kind: "file" }]);
  expect((await pending)?.options.map(({ label }) => label)).toEqual(["prose.md", "literal #.md"]);
});

it("filters by a typed basename that holds a literal percent", async () => {
  const completion = setup();
  const pending = completion.query("[x](50%");
  completion.reply([textFile, { name: "50%off.md", kind: "file" }]);
  expect((await pending)?.options.map(({ label }) => label)).toEqual(["50%off.md"]);
});

// The click path decodes the whole path at once and falls back to raw text on
// a malformed escape, so a bad escape anywhere in the path (typed prefix or
// preserved suffix) would retarget the inserted name.
it.each([
  ["[x](50%off/", "[x](50%off/".length],
  ["[x](pr/readme%off.md)", "[x](pr".length],
])("offers nothing when %j has a malformed escape in its path", async (doc, pos) => {
  const completion = setup();
  const pending = completion.query(doc, false, pos);
  expect(completion.requests).toHaveLength(0);
  expect(await pending).toBeNull();
});

it("drops unknown, superseded, and timed-out replies", async () => {
  vi.useFakeTimers();
  try {
    const completion = setup();
    const first = completion.query("[x](");
    const second = completion.query("[x](assets/");
    expect(await first).toBeNull();
    expect(completion.resolve(completion.requests[0].requestId, [textFile])).toBe(false);
    expect(completion.resolve("unknown", [textFile])).toBe(false);
    await vi.runAllTimersAsync();
    expect(await second).toBeNull();
    expect(completion.resolve(completion.requests[1].requestId, [textFile])).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

it("retries a failed post and caches a successful empty listing", async () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const completion = setup(
    vi.fn().mockImplementationOnce(() => {
      throw new Error("transport unavailable");
    })
  );
  try {
    const failed = await completion.query("[x](p");
    const retry = completion.query("[x](pr");
    expect(completion.requests).toHaveLength(2);
    completion.reply([]);
    expect(await failed).toBeNull();
    expect((await retry)?.options).toEqual([]);
    expect((await completion.query("[x](pro"))?.options).toEqual([]);
    expect(completion.requests).toHaveLength(2);
  } finally {
    completion.dispose();
    error.mockRestore();
  }
});

function mount(doc: string, completion: ReturnType<typeof setup>, readOnly = new Compartment()) {
  const view = new EditorView({
    doc,
    selection: { anchor: doc.length },
    extensions: [
      quollMarkdownLanguage(),
      resourceBase,
      history(),
      readOnly.of(EditorState.readOnly.of(false)),
      quollLinkCompletion(completion.source),
      completion.onUpdate,
    ],
    parent: document.body,
  });
  settledView(view);
  return view;
}

function type(view: EditorView, char: string) {
  const from = view.state.selection.main.head;
  view.dispatch({
    changes: { from, insert: char },
    selection: { anchor: from + char.length },
    userEvent: "input.type",
  });
}

async function open(
  view: EditorView,
  completion: ReturnType<typeof setup>,
  entries: DirectoryEntry[]
) {
  expect(startCompletion(view)).toBe(true);
  await vi.waitFor(() => expect(completion.requests).toHaveLength(1));
  completion.reply(entries);
  await vi.waitFor(() => expect(completionStatus(view.state)).toBe("active"));
}

it("retries after a timeout on the next basename edit and discards the late reply", async () => {
  vi.useFakeTimers();
  const completion = setup();
  const view = mount("[x](", completion);
  try {
    type(view, "p");
    await vi.waitFor(() => expect(completion.requests).toHaveLength(1));
    const expiredId = completion.requests[0].requestId;
    await vi.advanceTimersByTimeAsync(2000);
    expect(completionStatus(view.state)).toBeNull();

    type(view, "r");
    await vi.waitFor(() => expect(completion.requests).toHaveLength(2));
    expect(completion.resolve(expiredId, [image])).toBe(false);
    completion.reply([textFile]);
    await vi.waitFor(() => expect(acceptCompletion(view)).toBe(true));
    expect(view.state.doc.toString()).toBe("[x](prose.md");
  } finally {
    view.destroy();
    completion.dispose();
    vi.useRealTimers();
  }
});

it("retries a null directory reply on the next basename edit and applies the fresh listing", async () => {
  const completion = setup();
  const view = mount("[x](", completion);
  const unsubscribe = subscribeToHost((message) => {
    if (message.type === "directory-listing") {
      completion.resolve(message.requestId, message.entries);
    }
  });
  try {
    type(view, "p");
    await vi.waitFor(() => expect(completion.requests).toHaveLength(1));
    window.dispatchEvent(
      new MessageEvent("message", {
        data: {
          protocol: PROTOCOL_VERSION,
          type: "directory-listing",
          requestId: completion.requests[0].requestId,
          entries: null,
        },
      })
    );
    await vi.waitFor(() => expect(completionStatus(view.state)).toBeNull());

    type(view, "r");
    await vi.waitFor(() => expect(completion.requests.map(({ dir }) => dir)).toEqual(["", ""]));
    completion.reply([textFile]);
    await vi.waitFor(() => expect(acceptCompletion(view)).toBe(true));
    expect(view.state.doc.toString()).toBe("[x](prose.md");
  } finally {
    unsubscribe();
    view.destroy();
    completion.dispose();
  }
});

it("filters each basename locally and requests each directory after a slash", async () => {
  const completion = setup();
  const view = mount("[x]", completion);
  const labels = () => currentCompletions(view.state).map(({ label }) => label);
  try {
    type(view, "(");
    await vi.waitFor(() => expect(completion.requests).toHaveLength(1));
    // Typing while the listing is in flight also reuses it.
    type(view, "a");
    completion.reply([directory, image, textFile]);
    await vi.waitFor(() => expect(labels()).toEqual(["assets/"]));
    for (const char of "ssets") {
      type(view, char);
    }
    await vi.waitFor(() => expect(labels()).toEqual(["assets/"]));
    expect(completion.requests.map(({ dir }) => dir)).toEqual([""]);

    type(view, "/");
    await vi.waitFor(() =>
      expect(completion.requests.map(({ dir }) => dir)).toEqual(["", "assets/"])
    );
    completion.reply([image, textFile]);
    await vi.waitFor(() => expect(labels()).toEqual(["picture.JPEG", "prose.md"]));
    type(view, "p");
    type(view, "i");
    await vi.waitFor(() => expect(labels()).toEqual(["picture.JPEG"]));
    type(view, "x");
    await vi.waitFor(() => expect(completionStatus(view.state)).toBeNull());
    type(view, "x");
    await vi.waitFor(() => expect(completionStatus(view.state)).toBeNull());
    expect(completion.requests).toHaveLength(2);
  } finally {
    view.destroy();
    completion.dispose();
  }
});

it("drops an in-flight reply when slash typing moves to the next directory", async () => {
  const completion = setup();
  const view = mount("[x](assets", completion);
  try {
    expect(startCompletion(view)).toBe(true);
    await vi.waitFor(() => expect(completion.requests).toHaveLength(1));
    const oldId = completion.requests[0].requestId;
    type(view, "/");
    expect(completion.resolve(oldId, [textFile])).toBe(false);
    await vi.waitFor(() =>
      expect(completion.requests.map(({ dir }) => dir)).toEqual(["", "assets/"])
    );
    completion.reply([image]);
    await vi.waitFor(() => expect(selectedCompletion(view.state)?.label).toBe(image.name));
  } finally {
    view.destroy();
    completion.dispose();
  }
});

it("inserts the encoded basename in one annotated, undoable transaction", async () => {
  const name = "Plan (é) #1 &amp;.md";
  const completion = setup();
  const view = mount("[see](", completion);
  const accepted = vi.fn();
  try {
    type(view, "P");
    await vi.waitFor(() => expect(completion.requests).toHaveLength(1));
    completion.reply([{ name, kind: "file" }]);
    await vi.waitFor(() => expect(selectedCompletion(view.state)?.label).toBe(name));
    const update = EditorView.updateListener.of((event) => {
      for (const transaction of event.transactions) {
        if (transaction.docChanged) {
          accepted(
            transaction.isUserEvent("input.complete"),
            transaction.annotation(pickedCompletion)
          );
        }
      }
    });
    // Add the listener after typing the prefix so it sees just completion.
    view.dispatch({ effects: StateEffect.appendConfig.of(update) });
    await vi.waitFor(() => expect(acceptCompletion(view)).toBe(true));
    const encoded = "Plan%20%28é%29%20%231%20%26amp;.md";
    expect(view.state.doc.toString()).toBe(`[see](${encoded}`);
    expect(accepted).toHaveBeenCalledExactlyOnceWith(
      true,
      expect.objectContaining({ label: name })
    );
    const href = decodeMarkdownDestination(encoded);
    expect(classifyLinkTarget(href)).toEqual({ kind: "workspace", href: encoded });
    expect(decodeURIComponent(href)).toBe(name);
    expect(undo(view)).toBe(true);
    expect(view.state.doc.toString()).toBe("[see](P");
  } finally {
    view.destroy();
    completion.dispose();
  }
});

it.each([
  ["assets", "assets"],
  ["assets\u00a0é", "assets%C2%A0é"],
])("accepts directory %j and opens the next listing", async (name, encoded) => {
  const completion = setup();
  const view = mount("[x](as", completion);
  try {
    await open(view, completion, [{ name, kind: "directory" }]);
    await vi.waitFor(() => expect(acceptCompletion(view)).toBe(true));
    expect(view.state.doc.toString()).toBe(`[x](${encoded}/`);
    await vi.waitFor(() =>
      expect(completion.requests.map(({ dir }) => dir)).toEqual(["", `${name}/`])
    );
    completion.reply([image]);
    await vi.waitFor(() => expect(selectedCompletion(view.state)?.label).toBe(image.name));
  } finally {
    view.destroy();
    completion.dispose();
  }
});

it.each(["anchor", "part%2Ftwo"])(
  "preserves the directory, fragment %j, and title",
  async (fragment) => {
    const completion = setup();
    const doc = `See [x](assets/pro(se)#${fragment} "title").`;
    const view = mount(doc, completion);
    try {
      view.dispatch({ selection: { anchor: doc.indexOf("pro") + 2 } });
      await open(view, completion, [textFile]);
      await vi.waitFor(() => expect(acceptCompletion(view)).toBe(true));
      expect(view.state.doc.toString()).toBe(`See [x](assets/prose.md#${fragment} "title").`);
      expect(completion.requests.map(({ dir }) => dir)).toEqual(["assets/"]);
    } finally {
      view.destroy();
      completion.dispose();
    }
  }
);

it("drops a name whose completed destination would exceed the link length cap", async () => {
  const completion = setup();
  // The typed destination fits MAX_HREF_LENGTH; inserting "prose.md" for "pr" pushes it over.
  const fragment = "a".repeat(MAX_HREF_LENGTH - "pr#".length);
  const pending = completion.query(`[x](pr#${fragment})`, false, "[x](pr".length);
  completion.reply([textFile, { name: "pr", kind: "file" }]);
  expect((await pending)?.options.map(({ label }) => label)).toEqual(["pr"]);
});

it("accepts a pipe in an image name without splitting the GFM table cell", async () => {
  const completion = setup();
  const doc = "| image | caption |\n| --- | --- |\n| ![](pi) | text |";
  const view = mount(doc, completion);
  const name = "picture|draft.JPEG";
  try {
    view.dispatch({ selection: { anchor: doc.indexOf("pi)") + 2 } });
    await open(view, completion, [{ name, kind: "file" }]);
    await vi.waitFor(() => expect(acceptCompletion(view)).toBe(true));
    const cells =
      syntaxTree(view.state)
        .topNode.getChild("Table")
        ?.getChild("TableRow")
        ?.getChildren("TableCell") ?? [];
    expect(cells).toHaveLength(2);
    const [cell] = cells;
    const raw = view.state.sliceDoc(cell.from, cell.to);
    expect(raw).toContain("![](picture%7Cdraft.JPEG)");
    const [rendered] = renderCellInline(raw.trim(), resourceBaseUrl) as HTMLImageElement[];
    expect(decodeURIComponent(new URL(rendered.src).pathname)).toBe(`/ws/notes/${name}`);
  } finally {
    view.destroy();
    completion.dispose();
  }
});

it("offers only directories for an intermediate component and preserves the suffix", async () => {
  const completion = setup();
  const doc = "[x](projects/readme.md)";
  const view = mount(doc, completion);
  try {
    view.dispatch({ selection: { anchor: doc.indexOf("projects") + 2 } });
    await open(view, completion, [textFile, { name: "proposals", kind: "directory" }]);
    expect(currentCompletions(view.state).map(({ label }) => label)).toEqual(["proposals/"]);
    await vi.waitFor(() => expect(acceptCompletion(view)).toBe(true));
    expect(view.state.doc.toString()).toBe("[x](proposals/readme.md)");
  } finally {
    view.destroy();
    completion.dispose();
  }
});

it("refuses a file choice when a directory suffix appears before apply", async () => {
  const completion = setup();
  const view = mount("[x](pr)", completion);
  try {
    const pos = view.state.doc.length - 1;
    view.dispatch({ selection: { anchor: pos } });
    await open(view, completion, [textFile]);
    const option = selectedCompletion(view.state);
    if (!option || typeof option.apply !== "function") {
      throw new Error("Expected a file completion with a custom apply callback");
    }
    view.dispatch({ changes: { from: pos, insert: "/readme.md" }, selection: { anchor: pos } });
    option.apply(view, option, "[x](".length, pos);
    expect(view.state.doc.toString()).toBe("[x](pr/readme.md)");
  } finally {
    view.destroy();
    completion.dispose();
  }
});

it.each([
  ["assets%3Fdraft", "assets?draft"],
  ["%20assets", " assets"],
])("accepts encoded image paths in %j and renders the listed file", async (encoded, dir) => {
  const completion = setup();
  const doc = `![](${encoded}/pi)`;
  const view = mount(doc, completion);
  const name = "picture?draft.JPEG";
  try {
    view.dispatch({ selection: { anchor: doc.length - 1 } });
    await open(view, completion, [{ name, kind: "file" }]);
    expect(completion.requests.map((request) => request.dir)).toEqual([`${dir}/`]);
    await vi.waitFor(() => expect(acceptCompletion(view)).toBe(true));
    const raw = view.state.doc.toString();
    expect(raw).toBe(`![](${encoded}/picture%3Fdraft.JPEG)`);
    const [rendered] = renderCellInline(raw, resourceBaseUrl) as HTMLImageElement[];
    expect(decodeURIComponent(new URL(rendered.src).pathname)).toBe(`/ws/notes/${dir}/${name}`);
  } finally {
    view.destroy();
    completion.dispose();
  }
});

it.each(["/../..", "//.."])(
  "rechecks the full image path when %j is added before apply",
  async (suffix) => {
    const completion = setup();
    const doc = "![](pr/picture.JPEG)";
    const view = mount(doc, completion);
    try {
      const pos = "![](pr".length;
      view.dispatch({ selection: { anchor: pos } });
      await open(view, completion, [{ name: "proposals", kind: "directory" }]);
      const option = selectedCompletion(view.state);
      if (!option || typeof option.apply !== "function") {
        throw new Error("Expected a directory completion with a custom apply callback");
      }
      view.dispatch({ changes: { from: pos, insert: suffix }, selection: { anchor: pos } });
      option.apply(view, option, "![](".length, pos);
      expect(view.state.doc.toString()).toBe(`![](pr${suffix}/picture.JPEG)`);
    } finally {
      view.destroy();
      completion.dispose();
    }
  }
);

it.each(["~~", "==", "**"])(
  "preserves the closing %s delimiter after an unfinished destination",
  async (mark) => {
    const completion = setup();
    const view = mount(`${mark}[x](pre${mark}`, completion);
    try {
      view.dispatch({ selection: { anchor: mark.length + "[x](pr".length } });
      await open(view, completion, [textFile]);
      await vi.waitFor(() => expect(acceptCompletion(view)).toBe(true));
      expect(view.state.doc.toString()).toBe(`${mark}[x](prose.md${mark}`);
    } finally {
      view.destroy();
      completion.dispose();
    }
  }
);

it("preserves adjacent strong emphasis after an unfinished destination", async () => {
  const completion = setup();
  const view = mount("[x](pre**bold**", completion);
  try {
    view.dispatch({ selection: { anchor: "[x](pr".length } });
    await open(view, completion, [textFile]);
    await vi.waitFor(() => expect(acceptCompletion(view)).toBe(true));
    expect(view.state.doc.toString()).toBe("[x](prose.md**bold**");
  } finally {
    view.destroy();
    completion.dispose();
  }
});

it("refuses a cached choice after a read-only switch", async () => {
  const completion = setup();
  const readOnly = new Compartment();
  const view = mount("[x](", completion, readOnly);
  try {
    await open(view, completion, [textFile]);
    view.dispatch({ effects: readOnly.reconfigure(EditorState.readOnly.of(true)) });
    const option = view.dom.querySelector(".cm-tooltip-autocomplete li[aria-selected]");
    expect(option?.textContent).toBe(textFile.name);
    option?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    expect(view.state.doc.toString()).toBe("[x](");
  } finally {
    view.destroy();
    completion.dispose();
  }
});
