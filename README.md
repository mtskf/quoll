<p align="center">
  <img src="images/hero.png" alt="Quoll is an Obsidian-style WYSIWYG editor for VS Code." width="900">
</p>

# Quoll

> An Obsidian-style WYSIWYG Markdown editor that opens in your VS Code tabs.

[![VS Marketplace version](https://badgen.net/vs-marketplace/v/mtskf.quoll)](https://marketplace.visualstudio.com/items?itemName=mtskf.quoll)
[![Marketplace installs](https://badgen.net/vs-marketplace/i/mtskf.quoll)](https://marketplace.visualstudio.com/items?itemName=mtskf.quoll)
[![Marketplace rating](https://badgen.net/vs-marketplace/rating/mtskf.quoll)](https://marketplace.visualstudio.com/items?itemName=mtskf.quoll&ssr=false#review-details)
[![Open VSX version](https://img.shields.io/open-vsx/v/mtskf/quoll?label=Open%20VSX)](https://open-vsx.org/extension/mtskf/quoll)
[![License: MIT](https://img.shields.io/github/license/mtskf/quoll)](LICENSE)

<p align="center">
  <img src="images/quoll-demo.gif" alt="A Markdown file in the VS Code text editor switches to Quoll in the same tab; clicking a heading and a bold phrase reveals their markers, two task checkboxes are ticked, and clicking a table turns it into its Markdown source for an edit" width="900">
</p>

## Quick start

1. **Install.** Search for **Quoll** in the Extensions view, or press `Ctrl/Cmd+P` and run `ext install mtskf.quoll`. It's on the [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=mtskf.quoll) and [Open VSX](https://open-vsx.org/extension/mtskf/quoll).
2. **Open a file.** With a Markdown file open, click the **cat** icon in the editor title bar (**Edit with Quoll**), or right-click the file → **Open With…** → **Markdown (Quoll)**.
3. **Make it the default (optional).** Right-click a Markdown file → **Open With…** → **Configure default editor…** → **Markdown (Quoll)**.

## Why Quoll?

- **Plain Markdown on disk.** The file is the only source of truth. Quoll renders it but doesn't rewrite it behind your back: it doesn't reformat the parts you didn't edit.
- **Nothing leaves your machine.** No telemetry and no background network requests. Remote images are blocked rather than fetched. Details in [Security Scope](SECURITY.md#scope).
- **Opt-in.** `.md` files keep opening in your usual editor until you choose Quoll, per file or as the default.

## Features

### Live editing, raw Markdown underneath

Move the caret into any construct to reveal its source; move away and it re-renders. Type plain Markdown such as `**bold**`, `*italic*` or `` `code` `` and it renders straight away. Edits sync to the document as you type; VS Code owns the file and saves as usual.

<p align="center">
  <img src="images/live-reveal.gif" alt="Caret moving into a heading and a bold span reveals their Markdown markers; typing **snacks** renders live" width="900">
</p>

### Interactive task lists

Toggle `- [ ]` / `- [x]` checkboxes directly in the rendered view — by click, or with `Ctrl/Cmd+L` when the caret is on the task's line. Every click is a real edit to the source.

<p align="center">
  <img src="images/tasks.gif" alt="Clicking checkboxes in a rendered task list checks and unchecks them" width="900">
</p>

### Editable GFM tables

Tables render from plain GFM pipes. Click a cell to edit the table's source; click away to re-render.

<p align="center">
  <img src="images/table.gif" alt="Clicking a table cell reveals the GFM pipe source; editing a cell and clicking away re-renders the table" width="900">
</p>

### Document outline

The outline panel lists the document's headings. Click one to jump to it, collapse a chevron to fold its sub-headings, or pin the panel open. Open it with the top-left button or `Ctrl/Cmd+Alt+O`.

<p align="center">
  <img src="images/outline.gif" alt="Opening the document outline and clicking a heading jumps to that section" width="900">
</p>

### Hand off to a coding agent

`Ctrl/Cmd+Alt+K` puts an `@file#L10-20` reference to the current file or selection into Claude Code. `Ctrl/Cmd+J` adds the whole file to the current Codex thread (tested on macOS only).

Unsaved edits are saved first, so the agent reads what you see; if that save can't be confirmed, nothing is sent. An untitled document can't be handed off: save it first, then open the saved file in Quoll.

### And the rest

- **Formatting shortcuts** — bold, italic, code, link and strikethrough on the usual keys (see [Keyboard shortcuts](#keyboard-shortcuts)), plus a whole-document formatter.
- **Find and replace** — `Ctrl/Cmd+F` opens a find widget like VS Code's, with a match count and toggles for match case, whole word and regular expression. Its arrow (or `Cmd+Option+F` / `Ctrl+H`) opens the replace row, with Replace and Replace All.
- **Links that open** — click a link, or press `Ctrl/Cmd+Enter` with the caret in it, to open a workspace file, jump to a `#heading`, or open a code reference such as `src/foo.ts:42`.
- **Rich blocks, rendered in place** — headings, lists, blockquotes, callouts (`[!TIP]`, `[!NOTE]`, …), images, and fenced code.
- **Frontmatter panel** — YAML frontmatter renders as a metadata block.
- **Folding** — fold a heading's section or a list item from the chevron in the gutter.
- **Long blocks collapse** — long code blocks and blockquotes collapse behind a "Show more" bar, and code blocks get one-click copy. The fold keys expand or collapse the block at the caret; in a read-only document, Tab to the bar and press Enter.
- **Heading-link suggestions** — type `#` inside a link destination, as in `[see](#`, to pick one of this document's headings; the suggested anchor is the one a click on the link jumps to.
- **Workspace path suggestions** — type `](` to browse files relative to the document, or `![](` to browse images. Choose a folder to continue inside it.
- **Image paste & drop** — pasted or dropped images save under `./assets/` and insert a relative link.
- **Plain paste** — `Ctrl/Cmd+Shift+V` pastes the clipboard as plain text, with no link wrapping, list re-indent or rich conversion.
- **Paste at several cursors** — every cursor gets the plain text, without conversion; if the clipboard has one line per cursor, each gets its own line. With a normal paste at bare carets, whole lines copied in Quoll without a selection go in once per destination line instead. A paste that includes files goes to the main cursor only.
- **Switch between rich and text** — flip between Quoll and the built-in text editor with `Ctrl/Cmd+Alt+E`, carrying your caret across.
- **Markdown lint & spellcheck** — lint findings show as inline underlines and in the **Problems** panel, and native spellcheck is on. A gutter dot and prose-style hints are opt-in. `Ctrl/Cmd+.` applies the suggested fix at the caret.
- **Tune the reading surface** — font family, size, line height, and column width, from the outline panel's Settings popover or `settings.json`.
- **Theme-aware** — follows your light/dark/high-contrast theme.
- **English and Japanese** — Quoll's own text appears in Japanese when that is VS Code's display language, and in English otherwise.

## Keyboard shortcuts

| Action | macOS | Windows/Linux | Rebindable |
| ------ | ----- | ------------- | ---------- |
| Bold / italic / code | `Cmd+B` / `Cmd+I` / `Cmd+E` | `Ctrl+B` / `Ctrl+I` / `Ctrl+E` | yes |
| Link / strikethrough | `Cmd+K` / `Cmd+Shift+X` | `Ctrl+K` / `Ctrl+Shift+X` | yes |
| Paste as plain text | `Cmd+Shift+V` | `Ctrl+Shift+V` | yes |
| Switch between Quoll and the text editor | `Cmd+Option+E` | `Ctrl+Alt+E` | text editor to Quoll only |
| Toggle the task on the caret's or selected line | `Cmd+L` | `Ctrl+L` | no |
| Toggle the outline panel | `Cmd+Option+O` | `Ctrl+Alt+O` | no |
| Find / next match | `Cmd+F` / `Cmd+G` or `F3` | `Ctrl+F` / `Ctrl+G` or `F3` | no |
| Find and replace | `Cmd+Option+F` | `Ctrl+H` | no |
| Select all matches, up to 1,000 (from the Find or Replace field) | `Option+Enter` | `Alt+Enter` | no |
| Open the link at the caret | `Cmd+Enter` | `Ctrl+Enter` | no |
| Apply the lint fix at the caret | `Cmd+.` | `Ctrl+.` | no |
| Fold / unfold, collapse / expand the block at the caret | `Cmd+Option+[` / `Cmd+Option+]` | `Ctrl+Shift+[` / `Ctrl+Shift+]` | no |
| Fold / unfold every section | `Ctrl+Option+[` / `Ctrl+Option+]` | `Ctrl+Alt+[` / `Ctrl+Alt+]` | no |
| Send a reference to Claude Code | `Cmd+Option+K` | `Ctrl+Alt+K` | no |
| Add the file to Codex | `Cmd+J` | `Ctrl+J` | no |

Shortcuts marked "no" are handled inside the editor, so they don't appear in Keyboard Shortcuts and can't be rebound. The rebindable ones are `quoll.format`, `quoll.pastePlain` and `quoll.toggleEditor`; if another app (such as a clipboard manager) takes `Cmd+Shift+V`, rebind `quoll.pastePlain`.

The switch to Quoll works while a `.md` file is showing in the text editor, even if you last clicked in the Explorer. It does nothing while you are typing in a terminal or an input field.

The Command Palette also has **Edit with Quoll**, **Quoll: Reopen in Text Editor** and **Quoll: Format Document**.

## Requirements

- VS Code `1.94.0` or newer.
- A trusted, local workspace. Quoll doesn't run in Restricted Mode or in virtual workspaces such as github.dev.

## Settings

Settings UI → search "Quoll", or `settings.json`. The editor-surface settings are also reachable from the outline panel's Settings popover.

Lint & spellcheck:

- `quoll.lint.problems.enabled` (default `true`) — mirror advisory lint findings into VS Code's **Problems** panel; the in-editor underlines stay on either way.
- `quoll.lint.gutter.enabled` (default `false`) — severity-coloured dot in a thin left gutter on lines with a lint finding.
- `quoll.lint.prose.enabled` (default `false`) — opt-in writing-style hints (passive voice, filler words, over-long sentences) as info-level squiggles.
- `quoll.editor.spellcheck` (default `true`) — native spellchecker on the editing surface.

Reading surface:

- `quoll.editor.fontFamily` (default `default`) — the VS Code interface font, a curated serif / sans reading font, or `mono` for your VS Code editor font (`editor.fontFamily`).
- `quoll.editor.fontSize`, `quoll.editor.lineHeight`, `quoll.editor.contentWidth` — size, spacing, and reading-column width.

## Known limitations

A few things work differently from the built-in text editor, or aren't supported yet:

<!-- Write relative image examples as bare paths (`./img.png`), never as Markdown image
     syntax: vsce rewrites `![](./x.png)` to an absolute GitHub URL when it publishes this
     README — even inside a code span — which turns a "relative path" example into an
     absolute one on the Marketplace page. Bare paths are left alone. -->

- **Raw HTML shows as source.** Quoll displays it as plain text rather than rendering it, and saves it exactly as written.
- **Images must be local and next to the document.** Relative paths such as `./img.png` display only for local files, and only when the image sits inside the document's own folder, so `../sibling/img.png` won't load. Remote (`https://…`) images are blocked. Pasted or dropped images must be PNG, JPEG, GIF or WebP, up to 10 MB.
- **Closing right after an edit:** if Quoll can't save your last edit as the tab closes, it opens that text in an untitled document so you don't lose it. Occasionally it can only show an error; if you see one, reopen the file to check what was saved.
- **Restarting extensions:** Quoll's tabs reopen by themselves after Restart Extensions, once their files have no unsaved changes. If one does not, for example because Quoll says that it cannot keep a recovery copy, copy your text from it, then close and reopen the file. Keys you press in the moment while a tab reopens are lost. If you typed something before that and Quoll cannot confirm that the file got it, Quoll keeps a copy if it can and tries to open it in an untitled tab, with a message. If VS Code is closed first, it tries again the next time you open a file in Quoll, for a remote workspace only there. Until then the copy lies unencrypted in VS Code's data folder, and traces can stay there. A crash of VS Code itself can lose about the last three seconds of typing; there are rarer cases, such as the first session after installing with two windows open.
- **Mixed line endings:** a file that mixes CRLF and LF is shown with a single kind of line ending. Opening and saving it without edits leaves the file on disk unchanged.
- **No MDX:** only `.md` files open in Quoll; `.mdx` isn't supported.
- **Not there yet:** a slash/block-insert menu, table column resizing, diff/git views and collaborative editing.

## Contributing

Contributions are welcome. The project is a single-root pnpm package (extension host + webview bundled together via esbuild).

```bash
git clone https://github.com/mtskf/quoll.git
cd quoll
pnpm install        # install all deps
pnpm build          # full build (tsc + esbuild → dist/)
pnpm test           # run the unit, browser and E2E suites
pnpm package        # build, then produce quoll.vsix
code --install-extension quoll.vsix   # then reload the window
```

Press `F5` in VS Code to launch an Extension Development Host with Quoll loaded. See [CONTRIBUTING.md](CONTRIBUTING.md) for the full contributor guide.

Found a bug or have a feature request? [Open an issue](https://github.com/mtskf/quoll/issues/new/choose).

## License

[MIT](LICENSE) — © 2026 Mitsuki Fukunaga and Quoll contributors.
