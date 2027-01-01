# Restart rig (dev-only)

Starts a real VS Code from outside and drives its window through Playwright, with real
keys. It has two suites:

- `smoke:edit`: type, save, close and open again. Compares the file's bytes and what the
  reopened page shows.
- `smoke:restart`: what happens to Quoll's tabs, and to text typed meanwhile, when the
  extension host restarts or crashes. The E2E suite cannot cover this, because its tests
  run inside the host that would have to die.

macOS only and local only; see [Why not in CI](#why-not-in-ci).

## Edit suite

```bash
pnpm smoke:edit                          # build, then every scenario (about 2.5 minutes)
pnpm smoke:edit crlf theme               # only these
```

| Scenario | What it does |
| --- | --- |
| `lf`, `crlf` | types in the middle and at the end of `scripts/preview/fixtures/visual-smoke.md`, with either line ending |
| `japanese` | inserts Japanese text, a surrogate pair, a joined emoji and a combining mark |
| `multiCursor` | types and deletes with three cursors |
| `undoRedo` | many undos and redos in a row |
| `outsideClean` | another program writes the file while nothing is unsaved |
| `outsideReload`, `outsideKeep` | the same with unsaved changes, and either answer to Quoll's question |
| `theme` | switches from light to dark and back between typing; also leaves `light.png` and `dark.png` |

## Restart suite

```bash
pnpm smoke:restart                       # build, then every scenario
pnpm smoke:restart clean typing          # only these
pnpm smoke:restart --stop=crash          # SIGKILL instead of "Restart Extension Host"
pnpm smoke:restart --stop=crash --app="<dir>/Visual Studio Code.app"   # another version
```

`--app` works for both suites, `--stop` only for this one.

VS Code 1.94 refuses the restart while a custom text editor is open, so use
`--stop=crash` there.

| Scenario | What it does |
| --- | --- |
| `clean` | the host dies under a saved file |
| `typing` | the same while the user types, with a second, hidden Quoll tab |
| `dirtySave`, `dirtyAutoSave`, `dirtyRevert` | the host dies under unsaved changes, which then become clean |
| `lateTextRefused`, `lateStoreRefused` | `localStorage` stops taking the text, or everything, when the host dies |
| `neverStores`, `stopsStoring` | the page cannot store text, from its start or later, so its tab must stay |
| `closedByHand` | the user closes the dead tab while a living Quoll page and a hidden dead one are open |
| `receiverDies`, `openingFails` | the same, but the host dies, or fails, while it opens the late text |
| `closedAlone` | the same without any other Quoll page |
| `reopeningFails` | VS Code refuses to open the file in Quoll again |
| `reloadDead`, `secondRestart` | the window reloads, or the host dies again, after the host died |
| `hostGone` | the host crashes three times, whatever `--stop` says; VS Code then starts no other until the window reloads |
| `slowHost` | the host hangs for a while and then goes on |
| `splitCopies` | the host dies under two copies of a file, each with its own late text |
| `renamed`, `swapped` | dead tabs whose files get another name, or each other's |
| `besidesText`, `besidesQuoll`, `besidesSettings` | the user is in another editor group, with that in front |
| `besidesOtherEditor` | the same with the custom editor of another extension, the rig's probe |
| `besidesExplorer` | the user is in the Explorer |
| `userMovesBefore`, `userMovesAfter` | the user goes to a third group while the tab is replaced |
| `noFolder` | a window without a folder |
| `reloadWindow`, `quit`, `dontSave` | nothing dies, so nothing may be reopened or opened |

## Result

| Exit code | Meaning |
| --- | --- |
| 0 | every scenario passed |
| 1 | `FAIL`: Quoll did not do what a scenario expects |
| 2 | `RIG?`: the rig broke in at least one scenario before any check had failed, so the run says nothing about it (wins over 1); also a wrong argument |

Each scenario leaves a folder in `artifacts/restart-rig/` with its log, VS Code's logs
and a last screenshot.

VS Code starts through `scripts/background-vscode.mjs` with a scratch profile and a
scratch copy of the built extension. In that copy, Quoll waits in the next host until the
rig has typed into the page of the dead one. If it takes keyboard focus all the same, the rig
stops it and ends with exit code 2.

## What each suite sees

| Suite | Real | Not covered |
| --- | --- | --- |
| `pnpm test:browser` | Quoll's webview code in Chromium, with its layout and keys | VS Code, the host, the file |
| `pnpm test:e2e` | the extension host in VS Code, its documents and files, the messages to and from the page | keys: the page never has the focus, so edits are sent as messages |
| `pnpm smoke:visual` | the built webview bundle in Chromium, and how it looks | the host is a stub |
| `pnpm smoke:edit` | all of it in one go: key, page, host, file, and the page again | see below |

Left for a person to check:

- IME conversion. Playwright inserts Japanese as finished text, so no composition happens.
- How the caret looks and feels: blinking, position, jumps while typing or scrolling.

## Why not in CI

CI runs the first two suites in the table, and neither suite of this rig. The rig needs
macOS: the launcher that keeps VS Code in the background and the guard that watches the
keyboard focus are both built on it, and the CI jobs for VS Code run on Linux. It also
finds its way by the class names and labels of VS Code's own window, which are not an API,
so a new VS Code could turn a pull request red without any change in Quoll.
