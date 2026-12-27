# Restart rig (dev-only)

What happens to Quoll's tabs, and to text typed meanwhile, when the extension host
restarts or crashes. The E2E suite cannot cover this, because its tests run inside the
host that would have to die. So the rig starts a real VS Code from outside, drives its
window through Playwright, and ends the host.

macOS only and local only; CI does not run it.

```bash
pnpm smoke:restart                       # build, then every scenario
pnpm smoke:restart clean typing          # only these
pnpm smoke:restart --stop=crash          # SIGKILL instead of "Restart Extension Host"
pnpm smoke:restart --stop=crash --app="<dir>/Visual Studio Code.app"   # another version
```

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
