// "The active tab shows a `.md` in the text editor" — the one rule behind both
// `quoll.toggleEditor`'s reverse direction and the context key its keybinding
// reads while focus is outside the text (for example in the Explorer).
//
// Why a context key of our own: VS Code's `editorLangId` exists only inside an
// editor's scope, and `resourceExtname` describes the SELECTED file while the
// Explorer has focus. No built-in key says what the active tab shows, so the
// keybinding's `when` in package.json reads the key published here.
//
// The key exists only once the extension is active; `onLanguage` in package.json
// activates it when a document opens. It names no language id on purpose: VS Code
// gives SKILL.md, *.prompt.md and other `.md` files languages of their own, so a
// list of ids would miss some. The price is a small activation in windows that
// open only other files.

import { commands, TabInputText, window } from "vscode";

const CONTEXT_KEY = "quoll.markdownTextTabActive";

/** True for a plain text tab on a `.md` file. A diff tab (TabInputTextDiff) and
 *  a Quoll tab (TabInputCustom) are different input classes, so both are false. */
export function isMarkdownTextInput(input: unknown): input is TabInputText {
  return input instanceof TabInputText && input.uri.path.toLowerCase().endsWith(".md");
}

function publish(): void {
  const active = isMarkdownTextInput(window.tabGroups.activeTabGroup.activeTab?.input);
  void commands.executeCommand("setContext", CONTEXT_KEY, active).then(undefined, (err) => {
    console.error("[quoll] setContext rejected", err);
  });
}

/** Keep the context key in step with the active tab. Both events are needed:
 *  moving between editor groups changes the active tab without a tab event. */
export function registerMarkdownTextTabContext(): { dispose(): void } {
  const subscriptions = [
    window.tabGroups.onDidChangeTabs(publish),
    window.tabGroups.onDidChangeTabGroups(publish),
  ];
  publish();
  return {
    dispose: () => {
      for (const subscription of subscriptions) {
        subscription.dispose();
      }
    },
  };
}
