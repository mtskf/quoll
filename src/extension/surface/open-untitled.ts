import { commands, TabInputText, type Uri, window, workspace } from "vscode";

const TAB_TIMEOUT_MS = 2000;

/** Open `content` as a new untitled Markdown document, in a tab behind whatever
 *  is in front. From then on VS Code backs it up and asks before it is lost.
 *  Rejects when no tab shows it. */
export async function openUntitled(content: string): Promise<void> {
  const { uri } = await workspace.openTextDocument({ language: "markdown", content });
  // `background` is missing in the public typings: a deliberate exception to our
  // rule for stable APIs, kept in this one call. Bringing the old tab back after
  // a normal open loses keys typed meanwhile. VS Code's own Git extension uses
  // `background` too; should a later version drop it, the tab opens in front.
  await commands.executeCommand("vscode.open", uri, {
    background: true,
    preserveFocus: true,
    preview: false,
  });
  await tabShown(uri);
}

/** The command returns nothing and can end without a tab, so the tab decides. */
function tabShown(uri: Uri): Promise<void> {
  const shown = () =>
    window.tabGroups.all.some((group) =>
      group.tabs.some(
        ({ input }) => input instanceof TabInputText && input.uri.toString() === uri.toString()
      )
    );
  if (shown()) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const finish = (settle: () => void) => {
      clearTimeout(timer);
      subscription.dispose();
      settle();
    };
    const timer = setTimeout(
      () => finish(() => reject(new Error("no tab shows the untitled document"))),
      TAB_TIMEOUT_MS
    );
    const subscription = window.tabGroups.onDidChangeTabs(() => {
      if (shown()) {
        finish(resolve);
      }
    });
  });
}
