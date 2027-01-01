// What a scenario of the rig can do in the VS Code window, and the contract of `check`.
//
// `check` is for what Quoll must do: a failed one makes the scenario a FAIL, whatever
// happens later. Anything else that goes wrong throws, which is RIG? if no check had
// failed before. So a check must not fail merely because the window is gone: read the
// window for it, which throws then.

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** What a user does and sees, on top of what the runner hands over. */
function desk(rig) {
  const { sleep, poll, hosts, workspace, logDir, userData, stop } = rig;

  /** The tabs of all editor groups, "*" for unsaved changes. */
  const tabs = () =>
    rig.page.evaluate(() =>
      [...document.querySelectorAll(".part.editor .tab")].map(
        (tab) =>
          tab.getAttribute("data-resource-name") + (tab.classList.contains("dirty") ? "*" : "")
      )
    );
  /** One string for each editor group: "!" when it is the active one, then its front tab. */
  const groups = () =>
    rig.page.evaluate(() =>
      [...document.querySelectorAll(".part.editor .editor-group-container")]
        .map((group) => ({ group, x: group.getBoundingClientRect().x }))
        .sort((a, b) => a.x - b.x)
        .map(({ group }) => {
          const front = group.querySelector(".tab.active")?.getAttribute("data-resource-name");
          return (group.classList.contains("active") ? "!" : "") + front;
        })
    );
  const untitled = async () => (await tabs()).filter((tab) => tab.startsWith("Untitled-"));
  const toasts = () => rig.page.locator(".notification-toast").allInnerTexts();
  const dialog = () => rig.page.locator(".monaco-dialog-box").count();
  const textInFront = () => rig.page.locator(".part.editor .monaco-editor").first().isVisible();

  /** Every Quoll page in the window. `old` pages were there when the host died, `hung`
   *  ones when it hung. */
  async function quollPages() {
    const pages = [];
    for (const frame of rig.page.frames()) {
      try {
        const seen = await frame.evaluate(() => {
          const content = document.querySelector(".cm-content");
          return content && globalThis.__quollRig
            ? {
                old: globalThis.__quollRig.old,
                hung: globalThis.__quollRig.hung,
                text: [...content.querySelectorAll(".cm-line")]
                  .map((l) => l.textContent)
                  .join("\n"),
                banners: [...document.querySelectorAll(".quoll-banner")].map((b) => b.textContent),
              }
            : null;
        });
        if (seen) {
          const element = await frame.parentFrame().frameElement();
          const x = (await element.boundingBox())?.x ?? 0;
          pages.push({ ...seen, visible: await element.isVisible(), x, frame });
        }
      } catch {
        // The frame went away while we looked.
      }
    }
    return pages;
  }
  /** `nth`: counted from the left, among the groups with a Quoll page in front. */
  const pageInFront = async (nth = 0) =>
    (await quollPages()).filter((page) => page.visible).sort((a, b) => a.x - b.x)[nth];
  const livePage = async (nth) => {
    const page = await pageInFront(nth);
    return page && !page.old ? page : null;
  };
  /** A living page shows this file. */
  const shows = async (file, nth) => (await livePage(nth))?.text.includes(`text of ${file[0]}`);

  async function command(name) {
    await rig.page.keyboard.press("F1");
    const input = rig.page.locator(".quick-input-widget .quick-input-box input");
    await input.waitFor();
    await input.fill(`>${name}`);
    // By name, not Enter: the first row can be a command with a similar name.
    await rig.page
      .locator(".quick-input-widget .monaco-list-row")
      .filter({ hasText: new RegExp(`^\\s*${name.replace(/[()]/g, "\\$&")}`) })
      .first()
      .click();
    await sleep(700);
  }
  async function showTab(file) {
    await rig.page.locator(`.part.editor .tab[data-resource-name="${file}"]`).first().click();
    await sleep(800);
  }
  const keys = async (text) => {
    await rig.page.keyboard.type(text);
    await sleep(900);
  };
  const toggle = async () => {
    await rig.page.keyboard.press("Meta+Alt+KeyE");
    await sleep(1500);
  };
  /** Open it in the active group, as text. */
  async function openAsText(file) {
    const row = `.explorer-folders-view .monaco-list-row[aria-label^="${file}"]`;
    await rig.page.locator(row).click();
    await sleep(900);
  }
  /** Switch the active text editor to Quoll, whether or not a page comes up. */
  async function leaveText() {
    for (let i = 0; i < 8 && (await textInFront()); i++) {
      await toggle();
    }
  }
  /** A living page shows this file, in any group. `mark`: text that only this file has, in
   *  its first screen. */
  const inQuoll = async (file, mark = `text of ${file[0]}`) =>
    (await quollPages()).some((p) => p.visible && !p.old && p.text.includes(mark));
  async function toQuoll(file, mark) {
    await leaveText();
    await poll(`${file} in Quoll`, () => inQuoll(file, mark));
    await sleep(500);
  }
  async function openInQuoll(file, mark) {
    await openAsText(file);
    await toQuoll(file, mark);
  }
  /** A new, empty group on the right. The key that goes to the next group makes it. */
  async function newGroup() {
    // In a background window, a page learns that it has the focus only from its first
    // input. VS Code's frame around it looks for that every 250 ms, and then makes its
    // group the active one. If the key below were that input, this could undo the key.
    // So give it another one first, and wait for the next look.
    await rig.page.keyboard.press("Shift");
    await (await pageInFront())?.frame
      .parentFrame()
      .evaluate(() => new Promise((done) => setTimeout(done, 250)));
    await rig.page.keyboard.press(`Meta+Digit${(await groups()).length + 1}`);
    await sleep(800);
  }
  /** A new group on the right with this file as text, which becomes the active one. */
  async function openInNewGroup(file) {
    await newGroup();
    await openAsText(file);
  }
  /** Click into the text editor of this file. */
  const clickText = (file) =>
    rig.page
      .locator(".part.editor .view-line")
      .filter({ hasText: `text of ${file[0]}` })
      .click();
  /** Click into a page and type at the end of its text. */
  async function type(text, nth) {
    await (await pageInFront(nth)).frame.locator(".cm-content").click();
    await rig.page.keyboard.press("Meta+ArrowDown");
    await keys(text);
  }
  const pressInDialog = (button) =>
    rig.page
      .locator(".monaco-dialog-box .monaco-button")
      .filter({ hasText: button })
      .first()
      .click();

  function hostPid() {
    const pid = hosts().at(-1);
    const { stdout } = spawnSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" });
    if (!stdout.includes(userData)) {
      throw new Error(`pid ${pid} is not this window's extension host`);
    }
    return pid;
  }
  async function markPages(mark) {
    for (const { frame } of await quollPages()) {
      await frame.evaluate((name) => {
        globalThis.__quollRig[name] = true;
      }, mark);
    }
  }
  /** Run `meanwhile` while the living host hangs. */
  async function hangHost(meanwhile) {
    await markPages("hung");
    const pid = hostPid();
    process.kill(pid, "SIGSTOP");
    try {
      await meanwhile();
    } finally {
      process.kill(pid, "SIGCONT");
    }
  }
  /** End the extension host. Returns once it is gone. Quoll waits in the next one until
   *  `startQuoll`. */
  const holdHost = join(logDir, "hold-host");
  const startQuoll = () => rmSync(holdHost);
  let stoppedAt = 0;
  async function stopHost(how = stop) {
    writeFileSync(holdHost, "");
    await markPages("old");
    const pid = hostPid();
    if (how === "crash") {
      process.kill(pid, "SIGKILL");
    } else {
      await command("Developer: Restart Extension Host");
      if (await dialog()) {
        await pressInDialog(/^Restart Anyway/);
      }
      // The palette and the dialog took the keyboard focus out of the page.
      await (await pageInFront()).frame.locator(".cm-content").click();
    }
    const gone = () => spawnSync("ps", ["-p", String(pid)]).status !== 0;
    for (const end = Date.now() + 20_000; !gone(); await sleep(20)) {
      if (Date.now() > end) {
        throw new Error("the extension host did not end");
      }
    }
    stoppedAt = Date.now();
  }
  /** `meanwhile` runs before the next Quoll starts. Late text belongs there: about 10
   *  seconds later the page takes no more keys. */
  async function killHost(meanwhile = () => {}, how = stop) {
    const before = hosts().length;
    await stopHost(how);
    await meanwhile();
    startQuoll();
    await poll("the next extension host", () => hosts().length > before);
    await sleep(3000);
  }
  /** Type what no host will ever see, into the page of the dead host. */
  async function typeLate(text = "LATE", nth = 0) {
    await type("", nth);
    await rig.page.keyboard.type(`${text} `);
    const front = await pageInFront(nth);
    if (!front?.old || !front.text.includes(text)) {
      throw new Error("the page of the dead host did not take the late text");
    }
    rig.log(`typed ${text}`);
  }
  const isPaused = (page) => page.banners.some((b) => b.includes("editing is paused"));
  /** The page in front of a dead host says that it is paused, 20 seconds after the host
   *  ended at the latest, and takes no more keys. */
  async function checkPaused() {
    const paused = async () => {
      const page = await pageInFront();
      return page?.old && isPaused(page);
    };
    const left = Math.max(stoppedAt + 20_000 - Date.now(), 1000);
    const inTime = await poll("the banner", paused, left).catch(() => false);
    rig.check("the page says in time that it is paused", inTime, await view());
    await type("REFUSED");
    const { text } = await pageInFront();
    rig.check("it takes no more keys", !text.includes("REFUSED"), text);
  }
  /** What is open, for a failed check. */
  async function view() {
    const front = await pageInFront();
    const page = front ? `the page of the ${front.old ? "dead" : "living"} host` : "no Quoll page";
    const text = front?.text.slice(0, 40).split("\n").join(" ") ?? "";
    const open = `${(await tabs()).join(", ")}; groups: ${(await groups()).join(" | ")}`;
    return `${open}; in front: ${page}, "${text}"`;
  }
  /** Quoll reopened the file: a page of a living host shows it in front. */
  async function checkReopened(file, { timeout = 15_000, nth = 0 } = {}) {
    const reopened = await poll("a page", () => shows(file, nth), timeout).catch(() => false);
    return rig.check(`the dead tab of ${file} is reopened`, reopened, await view());
  }
  /** An untitled tab opens within `timeout`. A check of its own: one that comes late
   *  would satisfy every later look. */
  async function checkUntitledWithin(timeout) {
    const some = async () => (await untitled()).length > 0;
    const opened = await poll("an untitled tab", some, timeout).catch(() => false);
    rig.check("an untitled tab opens in time", opened, await tabs());
  }
  /** Each late text is in an untitled tab of its own, and a message names its file.
   *  Leaves one of those tabs in front. */
  async function checkHandedOver(...late) {
    const wanted = late.length > 0 ? late : [["a.md", "LATE"]];
    const all = async () => (await untitled()).length >= wanted.length;
    await poll("the untitled tabs", all, 5000).catch(() => {});
    const found = await untitled();
    if (!rig.check("each late text has one tab", found.length === wanted.length, await tabs())) {
      return;
    }
    // The message follows the tab, and takes a moment to be drawn.
    const news = async () => (await toasts()).filter((t) => t.includes("so it kept a copy"));
    // VS Code shows two equal messages as one.
    const files = new Set(wanted.map(([file]) => file)).size;
    const told = async () => (await news()).length >= files;
    await poll("the messages", told, 2000).catch(() => {});
    const messages = await news();
    const contents = [];
    for (const tab of found) {
      await showTab(tab.replace("*", ""));
      contents.push(await rig.page.locator(".part.editor .view-lines").last().innerText());
    }
    rig.check("one message for each file", messages.length === files, await toasts());
    for (const [file, text] of wanted) {
      const named = messages.some((message) => message.includes(`${file} reached`));
      rig.check(`a message names ${file}`, named, messages);
      const held = contents.filter((content) => content.includes(text)).length === 1;
      rig.check(`an untitled tab holds "${text}"`, held, contents);
    }
  }
  const ended = async () =>
    (await toasts()).filter((t) => t.includes("after Quoll restarted may not be in the file"));
  /** The message about the dead tabs that are gone: each file is named once. */
  async function checkEnded(...files) {
    const naming = (messages, file) => messages.filter((m) => m.includes(`typed in ${file} after`));
    const told = async () => {
      const messages = await ended();
      return files.every((file) => naming(messages, file).length > 0);
    };
    await poll("the message", told, 5000).catch(() => {});
    for (const file of files) {
      const once = naming(await ended(), file).length === 1;
      rig.check(`one message says that the page of ${file} ended`, once, await toasts());
    }
  }
  /** The fate of the next `vscode.openWith`; see host-entry.cjs. */
  const nextOpenWith = join(logDir, "next-open-with");
  const steer = (fate) => writeFileSync(nextOpenWith, fate);
  const heldBack = () => existsSync(join(logDir, "held.log"));
  const letGo = () => rmSync(nextOpenWith);
  const openedWith = () => {
    const file = join(logDir, "open-with.log");
    return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : [];
  };

  return {
    ...rig,
    // Not a copy: a restart of VS Code replaces it.
    get page() {
      return rig.page;
    },
    tabs,
    groups,
    untitled,
    toasts,
    dialog,
    textInFront,
    quollPages,
    pageInFront,
    livePage,
    shows,
    command,
    showTab,
    keys,
    toggle,
    openAsText,
    leaveText,
    inQuoll,
    toQuoll,
    openInQuoll,
    newGroup,
    openInNewGroup,
    clickText,
    type,
    pressInDialog,
    stopHost,
    startQuoll,
    killHost,
    hangHost,
    typeLate,
    isPaused,
    checkPaused,
    view,
    checkReopened,
    checkUntitledWithin,
    checkHandedOver,
    ended,
    checkEnded,
    steer,
    heldBack,
    letGo,
    openedWith,
    disk: (file) => readFileSync(join(workspace, file), "utf8"),
    save: async () => {
      await rig.page.keyboard.press("Meta+KeyS");
      await sleep(1200);
    },
    closeTab: async () => {
      await rig.page.keyboard.press("Meta+KeyW");
      await sleep(1000);
    },
  };
}

export const scenario = (run, options) => ({ ...options, run: (rig) => run(desk(rig)) });
