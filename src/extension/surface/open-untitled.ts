import { commands, EndOfLine, TabInputText, type Uri, window, workspace } from "vscode";
import { sameTextIgnoringEol } from "../../shared/text-equality.js";
import { canonicalizeText } from "../session/document-canonical.js";

const TAB_TIMEOUT_MS = 2000;

/** The openings under way, by their text with LF line endings. */
const underWay = new Map<string, Promise<void>>();

/** Open `content` as an untitled Markdown document, in a tab behind whatever is in
 *  front. From then on VS Code backs it up and asks before it is lost. Rejects
 *  when no tab shows it.
 *
 *  The same text can arrive twice: from the host's rescue of a failed write and
 *  from the page that kept it, or again after a failed try. An unsaved untitled
 *  document that holds it already is enough, and calls at the same moment share one
 *  opening. Other texts never wait for it: VS Code may not answer. */
export function openUntitled(content: string): Promise<void> {
  const key = canonicalizeText(content, EndOfLine.LF);
  let opening = underWay.get(key);
  if (opening === undefined) {
    opening = findOrOpen(content).finally(() => underWay.delete(key));
    underWay.set(key, opening);
  }
  return opening;
}

async function findOrOpen(content: string): Promise<void> {
  const known = workspace.textDocuments.find(
    // Not dirty: it was just discarded, and its text goes with it.
    (doc) => doc.isUntitled && doc.isDirty && sameTextIgnoringEol(doc.getText(), content)
  );
  const { uri } = known ?? (await workspace.openTextDocument({ language: "markdown", content }));
  if (hasTab(uri)) {
    return;
  }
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

const hasTab = (uri: Uri): boolean =>
  window.tabGroups.all.some((group) =>
    group.tabs.some(
      ({ input }) => input instanceof TabInputText && input.uri.toString() === uri.toString()
    )
  );

/** The command returns nothing and can end without a tab, so the tab decides. */
function tabShown(uri: Uri): Promise<void> {
  if (hasTab(uri)) {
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
      if (hasTab(uri)) {
        finish(resolve);
      }
    });
  });
}
