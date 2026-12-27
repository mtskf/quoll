// The restart rig's scenarios. Each drives a real VS Code window; see run.mjs.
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
  async function toQuoll(file) {
    for (let i = 0; i < 8 && (await textInFront()); i++) {
      await toggle();
    }
    const visible = async () =>
      (await quollPages()).some(
        (p) => p.visible && !p.old && p.text.includes(`text of ${file[0]}`)
      );
    await poll(`${file} in Quoll`, visible);
    await sleep(500);
  }
  async function openInQuoll(file) {
    await openAsText(file);
    await toQuoll(file);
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

const scenario = (run, options) => ({ ...options, run: (rig) => run(desk(rig)) });

/** Unsaved changes hold a dead tab back until `makeClean`; then it is reopened. */
const dirty = (makeClean, { keepsChanges = true, settings } = {}) =>
  scenario(
    async (d) => {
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
      await d.killHost(() => d.typeLate());
      d.check("no save prompt appears", (await d.dialog()) === 0);
      if (!(await checkHeldBack())) {
        return;
      }
      await d.checkPaused();
      if (!(await checkHeldBack())) {
        return;
      }
      await makeClean(d);
      await d.poll("a.md to be saved or reverted", async () => !(await d.tabs()).includes("a.md*"));
      if (await d.checkReopened("a.md")) {
        await d.checkUntitledWithin(3000);
        await d.checkHandedOver();
        const files = (await d.tabs()).filter((tab) => !tab.startsWith("Untitled-"));
        d.check("a.md is open once, without changes", files.join() === "a.md", files);
      }
      const text = d.disk("a.md");
      const known = keepsChanges ? "holds" : "does not hold";
      d.check(`the file ${known} the known text`, text.includes("KNOWN") === keepsChanges, text);
      d.check("the file does not hold the late text", !text.includes("LATE"), text);
    },
    { settings }
  );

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
    d.startQuoll();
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
    await d.killHost(() => d.typeLate());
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

/** The page of a.md cannot store its text, so its tab must stay, until the user closes it. */
const cannotStore = (breakStorage) =>
  scenario(async (d) => {
    await breakStorage(d);
    const banner = d.poll("the banner", async () => {
      const { frame } = await d.pageInFront();
      return (await frame.locator("body").innerText()).includes("cannot keep a recovery copy");
    });
    d.check("the page says so", await banner.catch(() => false));
    const openedWith = d.openedWith();
    await d.killHost();
    await d.sleep(3000);
    const stays = (await d.pageInFront())?.old && (await d.tabs()).join() === "a.md";
    d.check("the dead tab stays", stays, await d.view());
    d.check("Quoll opened nothing", d.openedWith().length === openedWith.length, d.openedWith());
    d.check("no message appears yet", (await d.toasts()).length === 0, await d.toasts());
    await d.checkPaused();
    const { banners } = await d.pageInFront();
    d.check("both banners stand", banners.length === 2, banners);
    await d.closeTab();
    await d.checkEnded("a.md");
  });

/** a.md in Quoll on the left. `arrange` opens the rest; `focus` puts the user there once
 *  the host is dead. Afterwards the group in front and the keyboard are where they were. */
const besides = (arrange, focus, finish) =>
  scenario(async (d) => {
    await d.openInQuoll("a.md");
    await arrange(d);
    await d.stopHost();
    await focus(d);
    const before = await d.groups();
    d.startQuoll();
    await d.checkReopened("a.md");
    await d.sleep(3000);
    await finish(d, before);
    d.check("no message appears", (await d.toasts()).length === 0, await d.toasts());
  });
const checkGroups = async (d, wanted) => {
  const groups = await d.groups();
  d.check("the groups are as they were", groups.join() === wanted.join(), groups);
};
const textOf = (d, file) =>
  d.page
    .locator(".part.editor .view-line")
    .filter({ hasText: `text of ${file[0]}` })
    .innerText();
/** The text field of the probe's custom editor, which nothing else in the window has. */
async function otherField(d) {
  for (const frame of d.page.frames()) {
    const field = frame.locator("#restart-rig-other");
    if (await field.isVisible().catch(() => false)) {
      return field;
    }
  }
  return null;
}
const otherInFront = (d) =>
  d.poll("the probe's editor in front, beside a.md", async () => {
    const field = await otherField(d);
    return field && (await d.groups()).join() === "a.md,!other.rig";
  });

/** b.md is the active group's text, and the user goes to c.md in a third group while
 *  Quoll waits for `held` to open. */
const userMoves = (held) =>
  scenario(async (d) => {
    await d.openInQuoll("a.md");
    await d.openInNewGroup("b.md");
    await d.openInNewGroup("c.md");
    d.steer(`${held} holds`);
    await d.stopHost();
    await d.clickText("b.md");
    d.startQuoll();
    await d.poll("the opening to be held", d.heldBack);
    await d.clickText("c.md");
    d.letGo();
    await d.checkReopened("a.md");
    await d.sleep(2000);
    await checkGroups(d, ["a.md", "b.md", "!c.md"]);
    await d.keys("HERE");
    d.check("the keys go to c.md", (await textOf(d, "c.md")).includes("HERE"), await d.view());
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
    d.startQuoll();
    // The time limit counts from the swap: from the last look that saw the dead page.
    let swap = Date.now();
    for (const end = Date.now() + 15_000; Date.now() < end && !(await d.shows("a.md")); ) {
      await d.page.keyboard.type("q");
      if ((await d.pageInFront())?.old) {
        swap = Date.now();
      }
    }
    if (!(await d.checkReopened("a.md", { timeout: 1000 }))) {
      return;
    }
    await d.checkUntitledWithin(swap + 3000 - Date.now());
    // Keys pressed while the tab is being replaced are lost, which is a known limit.
    await d.sleep(1200);
    await d.keys("AGAIN");
    const focused = (await d.shows("a.md")) && (await d.livePage())?.text.includes("AGAIN");
    d.check("the focus stays in a.md", focused, await d.view());
    await d.checkHandedOver();
    const files = (await d.tabs()).filter((tab) => !tab.startsWith("Untitled-"));
    d.check("both files are open once", files.sort().join() === "a.md*,b.md", files);
    await d.showTab("b.md");
    await d.checkReopened("b.md");
  }),

  dirtySave: dirty((d) => d.save()),
  dirtyAutoSave: dirty(() => {}, {
    settings: { "files.autoSave": "afterDelay", "files.autoSaveDelay": 45_000 },
  }),
  dirtyRevert: dirty((d) => d.command("File: Revert File"), { keepsChanges: false }),

  lateTextRefused: lateWriteRefused("text"),
  lateStoreRefused: lateWriteRefused("all"),

  closedByHand: closedByHand(["c.md"], null, async (d) => {
    await d.checkUntitledWithin(10_000);
    await d.checkHandedOver();
  }),
  receiverDies: closedByHand(["c.md"], "hangs", async (d, firstTry) => {
    await firstTry();
    await d.killHost();
    // Its lock holds the text until the page of the dead receiver is gone.
    await d.showTab("c.md");
    await d.closeTab();
    await d.openInQuoll("d.md");
    await d.checkUntitledWithin(10_000);
    await d.checkHandedOver();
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
    await d.checkHandedOver();
  }),

  closedAlone: scenario(async (d) => {
    await d.openInQuoll("a.md");
    await d.type("KNOWN ");
    await d.killHost(() => d.typeLate());
    await d.closeTab();
    await d.pressInDialog(/Don.t Save/);
    await d.checkEnded("a.md");
    await d.openInQuoll("b.md");
    await d.checkUntitledWithin(10_000);
    await d.checkHandedOver();
  }),
  reopeningFails: scenario(async (d) => {
    await d.openInQuoll("a.md");
    await d.type("");
    d.steer("quoll.editMarkdown fails");
    await d.stopHost();
    await d.typeLate();
    d.startQuoll();
    await d.checkEnded("a.md");
    d.check("the file stays open as text", await d.textInFront(), await d.view());
    d.check("in one tab", (await d.tabs()).join() === "a.md", await d.tabs());
    await d.toQuoll("a.md");
    await d.checkUntitledWithin(10_000);
    await d.checkHandedOver();
  }),
  reloadDead: scenario(async (d) => {
    await d.openInQuoll("a.md");
    await d.type("KNOWN ");
    await d.killHost(() => d.typeLate());
    const before = d.hosts().length;
    await d.command("Developer: Reload Window");
    await d.poll("the next extension host", () => d.hosts().length > before);
    await d.checkReopened("a.md", { timeout: 40_000 });
    const text = (await d.livePage())?.text;
    d.check("the unsaved text is back", text?.includes("KNOWN"), text);
    await d.checkUntitledWithin(10_000);
    await d.checkHandedOver();
    d.check("no page is said to have ended", (await d.ended()).length === 0, await d.toasts());
  }),
  secondRestart: scenario(async (d) => {
    await d.openInQuoll("b.md");
    await d.openInQuoll("a.md");
    for (const time of ["first", "second"]) {
      d.log(`the ${time} restart`);
      await d.type("");
      await d.killHost();
      await d.checkReopened("a.md");
      await d.sleep(1500);
    }
    await d.showTab("b.md");
    await d.checkReopened("b.md");
    d.check("both are open once", (await d.tabs()).join() === "b.md,a.md", await d.tabs());
    d.check("no message appears", (await d.toasts()).length === 0, await d.toasts());
  }),
  // VS Code starts no fourth host after three crashes in five minutes.
  hostGone: scenario(async (d) => {
    await d.openInQuoll("a.md");
    for (const time of ["first", "second"]) {
      d.log(`the ${time} crash`);
      await d.type("");
      await d.killHost(undefined, "crash");
      await d.checkReopened("a.md");
      await d.sleep(1500);
    }
    await d.stopHost("crash");
    const before = d.hosts().length;
    await d.typeLate();
    d.startQuoll();
    await d.checkPaused();
    if (d.hosts().length > before) {
      throw new Error("VS Code started another extension host");
    }
    const { frame } = await d.pageInFront();
    // In place of the clipboard, which is the user's.
    await frame.evaluate(() => {
      navigator.clipboard.writeText = async (text) => {
        globalThis.__quollRig.copied = text;
      };
    });
    await frame.getByRole("button", { name: "Copy draft" }).click();
    const copied = await frame.evaluate(() => globalThis.__quollRig.copied);
    const whole = copied?.includes("text of a") && copied.includes("LATE");
    d.check("Copy draft copies the whole text", whole, copied);
    await d.command("Developer: Reload Window");
    await d.poll("the next extension host", () => d.hosts().length > before);
    await d.checkReopened("a.md", { timeout: 40_000 });
    await d.checkUntitledWithin(10_000);
    await d.checkHandedOver();
  }),
  slowHost: scenario(async (d) => {
    await d.openInQuoll("b.md");
    await d.openInQuoll("a.md");
    await d.type("");
    const paused = async () => (await d.quollPages()).filter(d.isPaused).length;
    for (const end = Date.now() + 25_000; Date.now() < end; await d.sleep(500)) {
      if ((await paused()) > 0) {
        d.check("no page of a healthy host pauses", false);
        return;
      }
    }
    await d.hangHost(async () => {
      await d.page.keyboard.type("HELD ");
      const both = d.poll("the banners", async () => (await paused()) === 2, 20_000);
      const pause = await both.catch(() => false);
      d.check("both pages pause, also the hidden one", pause, await paused());
      await d.type("REFUSED");
    });
    // The same two pages, one of them still hidden, in one look: a page that is gone, or
    // was replaced, has not gone on.
    const goOn = async () => {
      const pages = (await d.quollPages()).filter((page) => page.hung);
      const hidden = pages.filter((page) => !page.visible);
      return pages.length === 2 && hidden.length === 1 && !pages.some(d.isPaused);
    };
    const both = d.poll("the pages to go on", goOn, 10_000);
    d.check("both go on once the host does", await both.catch(() => false), await d.view());
    await d.keys("AGAIN");
    await d.save();
    const text = d.disk("a.md");
    d.check("the file holds what was typed, once", text.endsWith("text of a\nHELD AGAIN"), text);
    await d.sleep(6000);
    const { text: shown } = await d.pageInFront();
    d.check("so does the page", shown.endsWith("text of a\nHELD AGAIN"), shown);
    await d.showTab("b.md");
    await d.type("ALSO");
    await d.save();
    const other = d.disk("b.md");
    d.check("the hidden page takes keys again too", other.endsWith("text of b\nALSO"), other);
    d.check("nothing is unsaved", !(await d.tabs()).join().includes("*"), await d.tabs());
    d.check("no message appears", (await d.toasts()).length === 0, await d.toasts());
  }),
  splitCopies: scenario(async (d) => {
    await d.openInQuoll("a.md");
    // Unsaved changes hold both back until each has its own late text.
    await d.type("KNOWN ");
    await d.command("View: Split Editor Right");
    await d.poll("the copy", () => d.shows("a.md", 1));
    await d.sleep(800);
    await d.killHost(async () => {
      await d.typeLate("LEFT", 0);
      await d.typeLate("RIGHT", 1);
    });
    await d.save();
    await d.checkReopened("a.md", { nth: 0 });
    await d.checkReopened("a.md", { nth: 1 });
    // The text tab that replaced the right copy must not have moved the left one's caret.
    await d.showTab("a.md");
    await d.keys("HERE");
    const { text } = await d.livePage(0);
    d.check("the left copy kept its caret", text.includes("KNOWN HERE"), text);
    await d.save();
    await d.checkHandedOver(["a.md", "LEFT"], ["a.md", "RIGHT"]);
    const files = (await d.tabs()).filter((tab) => !tab.startsWith("Untitled-"));
    d.check("both copies are open", files.join() === "a.md,a.md", files);
    d.check("no page is said to have ended", (await d.ended()).length === 0, await d.toasts());
  }),
  // VS Code opens a renamed file as text, also when its Quoll tab was alive.
  renamed: scenario(async (d) => {
    await d.openInQuoll("a.md");
    await d.type("KNOWN ");
    await d.killHost(() => d.typeLate());
    const openedWith = d.openedWith();
    await d.command("Restart Rig: Rename a.md to e.md");
    await d.checkEnded("a.md");
    d.check("only the new name is open", (await d.tabs()).join() === "e.md*", await d.tabs());
    const calls = d.openedWith();
    d.check("Quoll kept out of it", calls.length === openedWith.length, calls);
    await d.toQuoll("a.md"); // by its text
    const { text } = await d.livePage();
    d.check("the unsaved text moved along", text.includes("KNOWN"), text);
    await d.checkUntitledWithin(10_000);
    await d.checkHandedOver();
  }),
  swapped: scenario(async (d) => {
    await d.openInQuoll("a.md");
    await d.type("KNOWN ");
    await d.openInQuoll("b.md");
    await d.type("KNOWN ");
    await d.killHost(async () => {
      await d.typeLate("SECOND");
      await d.showTab("a.md");
      await d.typeLate("FIRST");
    });
    await d.command("Restart Rig: Swap a.md and b.md");
    await d.checkEnded("a.md", "b.md");
    const files = (await d.tabs()).join();
    d.check("both files are open once", files === "a.md*,b.md*" || files === "b.md*,a.md*", files);
    for (const [file, was] of [
      ["a.md", "b"],
      ["b.md", "a"],
    ]) {
      await d.showTab(file);
      await d.toQuoll(was); // by its text
      const { text } = await d.livePage();
      d.check(`${file} is the old ${was}.md`, text.includes("KNOWN"), text);
    }
    await d.checkHandedOver(["a.md", "FIRST"], ["b.md", "SECOND"]);
  }),

  neverStores: cannotStore(async (d) => {
    await d.openInQuoll("b.md");
    const { frame } = await d.pageInFront();
    await frame.evaluate(() => sessionStorage.setItem("rig.refuse", "all"));
    await d.closeTab();
    await d.openInQuoll("a.md");
    await d.type("");
  }),
  stopsStoring: cannotStore(async (d) => {
    await d.openInQuoll("a.md");
    const { frame } = await d.pageInFront();
    await frame.evaluate(() => {
      Object.assign(globalThis.__quollRig, { refuse: "all", dropEdits: true });
    });
    await d.type("UNSEEN ");
  }),

  besidesText: besides(
    (d) => d.openInNewGroup("b.md"),
    (d) => d.clickText("b.md"),
    async (d, before) => {
      await checkGroups(d, before);
      await d.keys("HERE");
      d.check("the keys go to b.md", (await textOf(d, "b.md")).includes("HERE"), await d.view());
    }
  ),
  besidesQuoll: besides(
    async (d) => {
      await d.openInNewGroup("b.md");
      await d.toQuoll("b.md");
    },
    (d) => d.type("", 1),
    async (d, before) => {
      await d.checkReopened("b.md", { nth: 1 });
      await checkGroups(d, before);
      await d.keys("HERE");
      const text = (await d.livePage(1))?.text;
      d.check("the keys go to b.md", text?.includes("HERE"), text);
    }
  ),
  besidesSettings: besides(
    async (d) => {
      await d.newGroup();
      await d.command("Preferences: Open Settings (UI)");
    },
    (d) =>
      d.page
        .locator(".settings-editor")
        .first()
        .click({ position: { x: 5, y: 5 } }),
    async (d) => {
      // Known limit: Quoll cannot make the settings' group the active one again.
      const fronts = (await d.groups()).map((group) => group.replace("!", ""));
      d.check("the settings are open beside a.md", fronts.length === 2, fronts);
      d.check("they are still shown", await d.page.locator(".settings-editor").isVisible());
    }
  ),
  besidesOtherEditor: besides(
    async (d) => {
      writeFileSync(join(d.workspace, "other.rig"), "");
      await d.openInNewGroup("other.rig"); // not as text: the probe's editor is its default
      await otherInFront(d);
    },
    async (d) => {
      await (await otherField(d)).click();
      await otherInFront(d);
    },
    // Known limit: the group is the active one again, but the keyboard focus can leave the
    // other editor's page at the first key. Tracked in .claude/docs/TODO.md.
    checkGroups
  ),
  besidesExplorer: besides(
    () => {},
    (d) => d.page.keyboard.press("Meta+Shift+KeyE"),
    async (d) => {
      const inExplorer = await d.page.evaluate(
        () => document.activeElement?.closest(".explorer-folders-view") !== null
      );
      d.check("the focus stays in the Explorer", inExplorer, await d.view());
    }
  ),
  userMovesBefore: userMoves("default"),
  userMovesAfter: userMoves("quoll.editMarkdown"),

  noFolder: scenario(
    async (d) => {
      await d.toQuoll("a.md");
      await d.type("");
      await d.stopHost();
      await d.typeLate();
      d.startQuoll();
      await d.checkReopened("a.md");
      await d.checkUntitledWithin(10_000);
      await d.checkHandedOver();
      d.check("no page is said to have ended", (await d.ended()).length === 0, await d.toasts());
    },
    { noFolder: true }
  ),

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
