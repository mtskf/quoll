// The restart rig's scenarios. Each drives a real VS Code window; see run.mjs.
//
// `check` is for what Quoll must do: a failed one makes the scenario a FAIL, whatever
// happens later. Anything else that goes wrong throws, which is RIG? if no check had
// failed before. So a check must not fail merely because the window is gone: read the
// window for it, which throws then.

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** What a user does and sees, on top of what the runner hands over. */
function desk(rig) {
  const { sleep, poll, hosts, workspace, logDir, userData, stop } = rig;

  /** The tabs of the only editor group, "*" for unsaved changes. */
  const tabs = () =>
    rig.page.evaluate(() =>
      [...document.querySelectorAll(".part.editor .tab")].map(
        (tab) =>
          tab.getAttribute("data-resource-name") + (tab.classList.contains("dirty") ? "*" : "")
      )
    );
  const untitled = async () => (await tabs()).filter((tab) => tab.startsWith("Untitled-"));
  const toasts = () => rig.page.locator(".notification-toast").allInnerTexts();
  const dialog = () => rig.page.locator(".monaco-dialog-box").count();
  const textInFront = () => rig.page.locator(".part.editor .monaco-editor").first().isVisible();

  /** Every Quoll page in the window. `old` pages were there when the host died. */
  async function quollPages() {
    const pages = [];
    for (const frame of rig.page.frames()) {
      try {
        const seen = await frame.evaluate(() => {
          const content = document.querySelector(".cm-content");
          return content && globalThis.__quollRig
            ? {
                old: globalThis.__quollRig.old,
                text: [...content.querySelectorAll(".cm-line")]
                  .map((l) => l.textContent)
                  .join("\n"),
              }
            : null;
        });
        if (seen) {
          const visible = await (await frame.parentFrame().frameElement()).isVisible();
          pages.push({ ...seen, visible, frame });
        }
      } catch {
        // The frame went away while we looked.
      }
    }
    return pages;
  }
  const pageInFront = async () => (await quollPages()).find((page) => page.visible);
  const livePage = async () => {
    const page = await pageInFront();
    return page && !page.old ? page : null;
  };
  /** A living page shows this file. */
  const shows = async (file) => (await livePage())?.text.includes(`text of ${file[0]}`);

  async function command(name) {
    await rig.page.keyboard.press("F1");
    const input = rig.page.locator(".quick-input-widget .quick-input-box input");
    await input.waitFor();
    await input.fill(`>${name}`);
    // By name, not Enter: the first row can be a command with a similar name.
    await rig.page
      .locator(".quick-input-widget .monaco-list-row")
      .filter({ hasText: new RegExp(`^\\s*${name}`) })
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
  async function openInQuoll(file) {
    const row = `.explorer-folders-view .monaco-list-row[aria-label^="${file}"]`;
    await rig.page.locator(row).click();
    await sleep(900);
    for (let i = 0; i < 8 && (await textInFront()); i++) {
      await toggle();
    }
    await poll(`${file} in Quoll`, () => shows(file));
    await sleep(500);
  }
  /** Click into the page in front and type at the end of its text. */
  async function type(text) {
    await (await pageInFront()).frame.locator(".cm-content").click();
    await rig.page.keyboard.press("Meta+ArrowDown");
    await keys(text);
  }
  const pressInDialog = (button) =>
    rig.page
      .locator(".monaco-dialog-box .monaco-button")
      .filter({ hasText: button })
      .first()
      .click();

  /** End the extension host. Returns once it is gone; the next one is not up yet. */
  async function stopHost() {
    const pages = await quollPages();
    for (const { frame } of pages) {
      await frame.evaluate(() => {
        globalThis.__quollRig.old = true;
      });
    }
    const pid = hosts().at(-1);
    const { stdout } = spawnSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" });
    if (!stdout.includes(userData)) {
      throw new Error(`pid ${pid} is not this window's extension host`);
    }
    if (stop === "crash") {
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
  }
  async function killHost() {
    const before = hosts().length;
    await stopHost();
    await poll("the next extension host", () => hosts().length > before);
    await sleep(3000);
  }
  /** Type what no host will ever see, into the page of the dead host. */
  async function typeLate() {
    await rig.page.keyboard.type("LATE ");
    const front = await pageInFront();
    if (!front?.old || !front.text.includes("LATE")) {
      throw new Error("the page of the dead host did not take the late text");
    }
    rig.log("typed LATE");
  }
  /** What is open, for a failed check. */
  async function view() {
    const front = await pageInFront();
    const page = front ? `the page of the ${front.old ? "dead" : "living"} host` : "no Quoll page";
    const text = front?.text.slice(0, 40).split("\n").join(" ") ?? "";
    return `${(await tabs()).join(", ")}; in front: ${page}, "${text}"`;
  }
  /** Quoll reopened the file: a page of a living host shows it in front. */
  async function checkReopened(file, timeout = 15_000) {
    const reopened = await poll("a page", () => shows(file), timeout).catch(() => false);
    return rig.check(`the dead tab of ${file} is reopened`, reopened, await view());
  }
  /** An untitled tab opens within `timeout`. A check of its own: one that comes late
   *  would satisfy every later look. */
  async function checkUntitledWithin(timeout) {
    const some = async () => (await untitled()).length > 0;
    const opened = await poll("an untitled tab", some, timeout).catch(() => false);
    rig.check("an untitled tab opens in time", opened, await tabs());
  }
  /** One untitled tab brings `text`, and one message says so. Leaves that tab in front. */
  async function checkHandedOver(text) {
    const found = await untitled();
    if (!rig.check("one untitled tab is open", found.length === 1, await tabs())) {
      return;
    }
    // The message follows the tab, and takes a moment to be drawn.
    const news = async () => (await toasts()).filter((t) => t.includes("so it kept a copy"));
    await poll("the message", async () => (await news()).length > 0, 2000).catch(() => {});
    const messages = await news();
    const named = messages.length === 1 && messages[0].includes("typed in a.md");
    rig.check("one message names the file", named, await toasts());
    await showTab(found[0].replace("*", ""));
    const content = await rig.page.locator(".part.editor .view-lines").first().innerText();
    rig.check("the untitled tab holds the late text", content.includes(text), content);
  }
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
    untitled,
    toasts,
    dialog,
    textInFront,
    pageInFront,
    livePage,
    shows,
    command,
    showTab,
    keys,
    toggle,
    openInQuoll,
    type,
    pressInDialog,
    stopHost,
    killHost,
    typeLate,
    view,
    checkReopened,
    checkUntitledWithin,
    checkHandedOver,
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

const scenario = (run, settings) => ({ settings, run: (rig) => run(desk(rig)) });

/** Unsaved changes hold a dead tab back until `makeClean`; then it is reopened. */
const dirty = (makeClean, { keepsChanges = true, settings } = {}) =>
  scenario(async (d) => {
    const checkHeldBack = async () => {
      if (d.disk("a.md").includes("KNOWN")) {
        throw new Error("a.md was saved before the scenario got that far");
      }
      const held = (await d.tabs()).join() === "a.md*" && (await d.pageInFront())?.old;
      return d.check("the unsaved tab stays as it is", held, await d.view());
    };
    await d.openInQuoll("a.md");
    await d.type("KNOWN ");
    d.log("typed KNOWN");
    if (!(await d.tabs()).includes("a.md*")) {
      throw new Error("a.md has no unsaved changes to begin with");
    }
    await d.killHost();
    d.check("no save prompt appears", (await d.dialog()) === 0);
    if (!(await checkHeldBack())) {
      return;
    }
    await d.type("");
    await d.typeLate();
    if (!(await checkHeldBack())) {
      return;
    }
    await makeClean(d);
    await d.poll("a.md to be saved or reverted", async () => !(await d.tabs()).includes("a.md*"));
    if (await d.checkReopened("a.md")) {
      await d.checkUntitledWithin(3000);
      await d.checkHandedOver("LATE");
      const files = (await d.tabs()).filter((tab) => !tab.startsWith("Untitled-"));
      d.check("a.md is open once, without changes", files.join() === "a.md", files);
    }
    const text = d.disk("a.md");
    const known = keepsChanges ? "holds" : "does not hold";
    d.check(`the file ${known} the known text`, text.includes("KNOWN") === keepsChanges, text);
    d.check("the file does not hold the late text", !text.includes("LATE"), text);
  }, settings);

/** `localStorage` refuses the late text, or everything, while the page of a dead host closes. */
const lateWriteRefused = (what) =>
  scenario(async (d) => {
    await d.openInQuoll("a.md");
    await d.type("");
    const { frame } = await d.pageInFront();
    await frame.evaluate((refuse) => {
      globalThis.__quollRig.refuse = refuse;
    }, what);
    await d.stopHost();
    await d.typeLate();
    // Reopened by Quoll, or closed by hand: either way the next page brings the news.
    if (!(await d.poll("a page", () => d.shows("a.md"), 10_000).catch(() => false))) {
      await d.closeTab();
      await d.openInQuoll("b.md");
    }
    const news = async () =>
      (await d.toasts()).filter((t) => t.includes("Text typed in a.md could not be kept."));
    await d.poll("the message", async () => (await news()).length > 0, 10_000).catch(() => {});
    const next = await d.poll("a live page", d.livePage);
    const keeping = await next.frame.evaluate(() => sessionStorage.getItem("rig.keeping"));
    if (keeping === "unclear") {
      throw new Error("Quoll wrote an entry in which the rig cannot see the late text");
    }
    d.check("Quoll tried to keep the late text", keeping === "refused", keeping);
    d.check("one message reports the loss", (await news()).length === 1, await d.toasts());
    const left = await next.frame.evaluate(() =>
      [localStorage, sessionStorage].flatMap((store) =>
        Object.keys(store).filter((key) => key.startsWith("quoll.kept."))
      )
    );
    d.check("nothing is left in either store", left.length === 0, left);
  });

/** The user closes a dead tab with late text while other Quoll pages are open: a hidden
 *  dead one, and a living one for each of `living`. Unsaved changes keep the tab from
 *  being reopened before. `next` is the fate of the first try to open the late text. */
const closedByHand = (living, next, finish) =>
  scenario(async (d) => {
    await d.openInQuoll("b.md");
    await d.openInQuoll("a.md");
    await d.type("KNOWN ");
    await d.killHost();
    await d.type("");
    await d.typeLate();
    for (const file of living) {
      await d.openInQuoll(file);
    }
    const nextUntitled = join(d.logDir, "next-untitled");
    if (next) {
      writeFileSync(nextUntitled, next);
    }
    await d.showTab("a.md");
    if (!(await d.pageInFront())?.old) {
      throw new Error("the tab of a.md is not dead any more");
    }
    await d.closeTab();
    await d.pressInDialog(/Don.t Save/);
    await finish(d, () => d.poll("the first try", () => !existsSync(nextUntitled)));
  });

/** Nothing died: these tabs, these `openWith` calls since the start, and no message. */
async function checkQuiet(d, { tabs, openedWith }) {
  await d.sleep(6000);
  d.check("the tabs are the same", (await d.tabs()).join() === tabs.join(), await d.tabs());
  const calls = d.openedWith();
  d.check("Quoll reopened nothing", calls.join() === openedWith.join(), calls);
  d.check("no message appears", (await d.toasts()).length === 0, await d.toasts());
}
/** Two saved files in Quoll come back through `start`, by VS Code's own restore. */
const healthy = (start) =>
  scenario(async (d) => {
    await d.openInQuoll("a.md");
    await d.openInQuoll("b.md");
    await d.type("SAVED ");
    await d.save();
    const before = { tabs: await d.tabs(), openedWith: d.openedWith() };
    await start(d);
    for (const file of ["b.md", "a.md"]) {
      const listed = async () => (await d.tabs()).includes(file);
      await d.poll(`the tab of ${file}`, listed).catch(() => {});
      d.check(`the tab of ${file} is back`, await listed(), await d.tabs());
      await d.showTab(file);
      const shown = await d.poll("a page", () => d.shows(file), 30_000).catch(() => false);
      d.check(`${file} is back in Quoll`, shown, await d.view());
    }
    await checkQuiet(d, before);
  });

export const scenarios = {
  clean: scenario(async (d) => {
    await d.openInQuoll("a.md");
    await d.type("");
    await d.killHost();
    if (!(await d.checkReopened("a.md"))) {
      return;
    }
    await d.sleep(1200);
    d.check("nothing else is open", (await d.tabs()).join() === "a.md", await d.tabs());
    d.check("no message appears", (await d.toasts()).length === 0, await d.toasts());
    await d.keys("AGAIN");
    await d.save();
    const text = d.disk("a.md");
    d.check("typing and saving work without a click", text.includes("AGAIN"), text);
    await d.toggle();
    d.check("the toggle key goes to the text editor", await d.textInFront(), await d.tabs());
  }),

  typing: scenario(async (d) => {
    await d.openInQuoll("b.md");
    await d.openInQuoll("a.md");
    await d.type("");
    await d.stopHost();
    await d.typeLate();
    // The time limit counts from the swap: from the last look that saw the dead page.
    let swap = Date.now();
    for (const end = Date.now() + 15_000; Date.now() < end && !(await d.shows("a.md")); ) {
      await d.page.keyboard.type("q");
      if ((await d.pageInFront())?.old) {
        swap = Date.now();
      }
    }
    if (!(await d.checkReopened("a.md", 1000))) {
      return;
    }
    await d.checkUntitledWithin(swap + 3000 - Date.now());
    // Keys pressed while the tab is being replaced are lost, which is a known limit.
    await d.sleep(1200);
    await d.keys("AGAIN");
    const focused = (await d.shows("a.md")) && (await d.livePage())?.text.includes("AGAIN");
    d.check("the focus stays in a.md", focused, await d.view());
    await d.checkHandedOver("LATE");
    const files = (await d.tabs()).filter((tab) => !tab.startsWith("Untitled-"));
    d.check("both files are open once", files.sort().join() === "a.md*,b.md", files);
    await d.showTab("b.md");
    await d.checkReopened("b.md");
  }),

  dirtySave: dirty((d) => d.save()),
  dirtyAutoSave: dirty(() => {}, {
    settings: { "files.autoSave": "afterDelay", "files.autoSaveDelay": 12_000 },
  }),
  dirtyRevert: dirty((d) => d.command("File: Revert File"), { keepsChanges: false }),

  lateTextRefused: lateWriteRefused("text"),
  lateStoreRefused: lateWriteRefused("all"),

  closedByHand: closedByHand(["c.md"], null, async (d) => {
    await d.checkUntitledWithin(10_000);
    await d.checkHandedOver("LATE");
  }),
  receiverDies: closedByHand(["c.md"], "hangs", async (d, firstTry) => {
    await firstTry();
    await d.killHost();
    // Its lock holds the text until the page of the dead receiver is gone.
    await d.showTab("c.md");
    await d.closeTab();
    await d.openInQuoll("d.md");
    await d.checkUntitledWithin(10_000);
    await d.checkHandedOver("LATE");
  }),
  openingFails: closedByHand(["c.md", "d.md"], "fails", async (d, firstTry) => {
    await firstTry();
    const errors = async () =>
      (await d.toasts()).filter((t) => t.includes("could not reopen the unsaved draft for a.md"));
    await d.poll("the error", async () => (await errors()).length > 0, 5000).catch(() => {});
    d.check(
      "one error reports the failed opening",
      (await errors()).length === 1,
      await d.toasts()
    );
    await d.checkUntitledWithin(10_000);
    await d.checkHandedOver("LATE");
  }),

  reloadWindow: healthy(async (d) => {
    const before = d.hosts().length;
    await d.command("Developer: Reload Window");
    await d.poll("the next extension host", () => d.hosts().length > before);
  }),
  quit: healthy((d) => d.quitAndStart()),
  dontSave: scenario(async (d) => {
    await d.openInQuoll("a.md");
    await d.type("GONE ");
    const openedWith = d.openedWith();
    await d.closeTab();
    await d.pressInDialog(/Don.t Save/);
    await checkQuiet(d, { tabs: [], openedWith });
    await d.openInQuoll("a.md"); // the same calls as the first time, and no others
    await checkQuiet(d, { tabs: ["a.md"], openedWith: [...openedWith, ...openedWith] });
    const { text } = await d.pageInFront();
    d.check("the discarded text is not back", !text.includes("GONE"), text);
  }),
};
