// The scenarios in which nothing dies: type, save, close and open again, and compare the
// file's bytes and what the page shows. What they can do, and what `check` means: desk.mjs.

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { scenario } from "./desk.mjs";

const fixture = readFileSync(
  new URL("../preview/fixtures/visual-smoke.md", import.meta.url),
  "utf8"
);
const FIXTURE_MARK = "A paragraph with";
const crlf = (text) => text.replaceAll("\n", "\r\n");

/** Click into the line that holds `text`, and go to its start or its end. */
async function caretIn(d, text, end) {
  const { frame } = await d.pageInFront();
  await frame.locator(".cm-line").filter({ hasText: text }).first().click();
  await d.page.keyboard.press(end === "start" ? "Meta+ArrowLeft" : "Meta+ArrowRight");
}

/** The file holds exactly these bytes, within a moment. */
async function checkBytes(d, file, text) {
  const wanted = Buffer.from(text, "utf8");
  const read = () => readFileSync(join(d.workspace, file));
  const same = async () => read().equals(wanted);
  await d.poll("the bytes", same, 5000).catch(() => {});
  const found = read();
  return d.check(`${file} holds the expected bytes`, found.equals(wanted), {
    found: found.toString("utf8"),
    wanted: text,
  });
}

/** The page in front shows what `read` looks for. */
async function checkShown(d, what, read) {
  const shown = async () => {
    const page = await d.livePage();
    return page && read(page);
  };
  const seen = await d.poll(what, shown, 8000).catch(() => false);
  // Throws if the window is gone, which is no failure of Quoll's.
  return d.check(what, seen, { view: await d.view(), text: (await d.livePage())?.text });
}
/** For a file without Markdown syntax: the page shows all of its text, and only that. */
const checkText = (d, text) =>
  checkShown(d, "the page shows the whole text", (page) => page.text === text);

/** Save, compare the bytes, close the tab and open the file again in Quoll. */
async function saveAndReopen(d, file, text, mark) {
  await d.save();
  await checkBytes(d, file, text);
  const tabs = await d.tabs();
  d.check("nothing is unsaved", tabs.join() === file, tabs);
  await d.closeTab();
  const asked = (await d.dialog()) > 0;
  d.check("the tab closes without a question", !asked);
  if (asked) {
    await d.pressInDialog(/Don.t Save/);
  }
  await d.poll("the tab to close", async () => (await d.tabs()).length === 0);
  // Otherwise the page that was typed into could pass for the reopened one.
  await d.poll("its page to go", async () => (await d.quollPages()).length === 0);
  // Outside the check: if one of these two fails, the rig is broken, not Quoll.
  await d.openAsText(file);
  await d.leaveText();
  const opened = await d.poll("its page", () => d.inQuoll(file, mark)).catch(() => false);
  d.check(`${file} opens in Quoll again`, opened, await d.view());
  await checkBytes(d, file, text); // opening it wrote nothing
}

/** The shared fixture, with every kind of block that Quoll draws. */
const typeInFixture = (convert) =>
  scenario(
    async (d) => {
      await d.openInQuoll("smoke.md", FIXTURE_MARK);
      await caretIn(d, "Heading", "end");
      await d.keys(" typed");
      await d.page.keyboard.press("Enter");
      await d.keys("a new line");
      await d.page.keyboard.press("Meta+ArrowDown");
      await d.keys("the end");
      const typed = fixture.replace("# Heading\n", "# Heading typed\na new line\n");
      await saveAndReopen(d, "smoke.md", convert(`${typed}the end`), FIXTURE_MARK);
      await checkShown(d, "the page shows the typed lines", ({ text }) =>
        text.includes("Heading typed\na new line\n")
      );
      await checkShown(d, "the page draws the table", async ({ frame }) =>
        (await frame.locator(".cm-content table").first().innerText()).includes("left")
      );
      // Only the lines near the screen are in the page, so go there.
      await caretIn(d, "Heading", "end");
      await d.page.keyboard.press("Meta+ArrowDown");
      await checkShown(d, "the page shows the typed end", ({ text }) => text.endsWith("\nthe end"));
    },
    { files: { "smoke.md": convert(fixture) } }
  );

const LINES = "text of a\nsecond line\nthird line\n";
/** a.md without any Markdown syntax, so that the page shows its text as it is. */
const plain = (run, text = LINES) => scenario(run, { files: { "a.md": text } });

const THEIRS = "text of a\nwritten by another program\n";
const writeOutside = (d) => writeFileSync(join(d.workspace, "a.md"), THEIRS);
const pressInToast = (d, button) =>
  d.page.locator(".notification-toast .monaco-button").filter({ hasText: button }).click();
const asksAboutDisk = async (d) =>
  (await d.toasts()).some((toast) => toast.includes("This file changed on disk"));
/** Another program writes a.md while it has unsaved changes, and Quoll asks. */
async function conflict(d, answer) {
  await d.openInQuoll("a.md");
  await d.type("MINE");
  if (!(await d.tabs()).includes("a.md*")) {
    d.check("typing leaves unsaved changes", false, await d.view());
  }
  writeOutside(d);
  const asked = await d.poll("the question", () => asksAboutDisk(d), 10_000).catch(() => false);
  if (!d.check("Quoll asks what to do", asked, await d.toasts())) {
    return false;
  }
  await checkText(d, `${LINES}MINE`);
  await pressInToast(d, answer);
  return true;
}

export const editScenarios = {
  lf: typeInFixture((text) => text),
  crlf: typeInFixture(crlf),

  // Inserted as text: no IME takes part.
  japanese: plain(async (d) => {
    await d.openInQuoll("a.md");
    await caretIn(d, "春は", "start");
    for (let i = 0; i < 3; i++) {
      await d.page.keyboard.press("ArrowRight");
    }
    await d.keys("やうやう白くなりゆく、");
    // A surrogate pair, a joined emoji, and a letter with a separate voicing mark.
    const last = "𠮷野家 👩‍💻 か\u3099";
    await d.type(last);
    const text = `text of a\n春は、やうやう白くなりゆく、曙。\n${last}`;
    await saveAndReopen(d, "a.md", text);
    await checkText(d, text);
  }, "text of a\n春は、曙。\n"),

  multiCursor: plain(async (d) => {
    await d.openInQuoll("a.md");
    await caretIn(d, "text of a", "start");
    await d.page.keyboard.press("Meta+Alt+ArrowDown");
    await d.page.keyboard.press("Meta+Alt+ArrowDown");
    await d.keys("all ");
    await d.page.keyboard.press("Meta+ArrowRight");
    await d.keys("!?");
    await d.page.keyboard.press("Backspace");
    await d.sleep(900);
    const text = "all text of a!\nall second line!\nall third line!\n";
    await saveAndReopen(d, "a.md", text);
    await checkText(d, text);
  }),

  undoRedo: plain(async (d) => {
    const press = async (key, times) => {
      for (let i = 0; i < times; i++) {
        await d.page.keyboard.press(key);
      }
    };
    await d.openInQuoll("a.md");
    // Three steps of the history: `keys` waits longer than one step lasts.
    await d.type("one ");
    await d.keys("two ");
    await d.keys("three ");
    await press("Meta+KeyZ", 10);
    await checkText(d, LINES);
    await press("Meta+Shift+KeyZ", 10);
    await checkText(d, `${LINES}one two three `);
    for (let i = 0; i < 5; i++) {
      await press("Meta+KeyZ", 3);
      await press("Meta+Shift+KeyZ", 3);
    }
    await press("Meta+KeyZ", 1);
    await d.sleep(900);
    await saveAndReopen(d, "a.md", `${LINES}one two `);
    await checkText(d, `${LINES}one two `);
  }),

  outsideClean: plain(async (d) => {
    await d.openInQuoll("a.md");
    await d.type("MINE");
    await d.save();
    await checkBytes(d, "a.md", `${LINES}MINE`);
    const saved = await d.tabs();
    d.check("nothing is unsaved", saved.join() === "a.md", saved);
    writeOutside(d);
    await checkText(d, THEIRS);
    // It would come a moment after the write. Not with `poll`: a look that fails must not
    // count as one that saw nothing.
    let asked = false;
    for (const end = Date.now() + 2000; !asked && Date.now() < end; await d.sleep(250)) {
      asked = await asksAboutDisk(d);
    }
    d.check("Quoll does not ask what to do", !asked, await d.toasts());
    await d.type("MINE AGAIN");
    await saveAndReopen(d, "a.md", `${THEIRS}MINE AGAIN`);
    await checkText(d, `${THEIRS}MINE AGAIN`);
  }),
  outsideReload: plain(async (d) => {
    if (await conflict(d, "Reload from disk")) {
      await checkText(d, THEIRS);
      await d.type("MINE AGAIN");
      await saveAndReopen(d, "a.md", `${THEIRS}MINE AGAIN`);
      await checkText(d, `${THEIRS}MINE AGAIN`);
    }
  }),
  outsideKeep: plain(async (d) => {
    if (await conflict(d, "Keep my edits")) {
      await d.save();
      await checkBytes(d, "a.md", THEIRS); // VS Code refuses to save over it
      await checkText(d, `${LINES}MINE`);
      await pressInToast(d, "Overwrite");
      await d.sleep(1200);
      await saveAndReopen(d, "a.md", `${LINES}MINE`);
      await checkText(d, `${LINES}MINE`);
    }
  }),

  theme: scenario(
    async (d) => {
      const look = async () =>
        (await d.pageInFront()).frame.evaluate(() => ({
          kind: document.body.dataset.vscodeThemeKind,
          text: getComputedStyle(document.querySelector(".cm-content")).color,
        }));
      await d.openInQuoll("smoke.md", FIXTURE_MARK);
      await caretIn(d, "Heading", "end");
      const light = await look();
      if (light.kind !== "vscode-light") {
        throw new Error(`the window starts as ${light.kind}`);
      }
      await d.keys(" one");
      await d.page.screenshot({ path: join(d.logDir, "light.png") });
      for (const [kind, word] of [
        ["vscode-dark", " two"],
        ["vscode-light", " three"],
      ]) {
        await d.command("Preferences: Toggle between Light/Dark Themes");
        await checkShown(d, `the page turns ${kind}`, async () => (await look()).kind === kind);
        const { text } = await look();
        d.check(
          "the text has the theme's colour",
          (text === light.text) === (kind === light.kind),
          {
            light: light.text,
            now: text,
          }
        );
        await caretIn(d, "Heading", "end");
        await d.keys(word);
        await d.page.screenshot({ path: join(d.logDir, `${kind.slice(7)}.png`) });
      }
      const typed = fixture.replace("# Heading\n", "# Heading one two three\n");
      await saveAndReopen(d, "smoke.md", typed, FIXTURE_MARK);
      await checkShown(d, "the page shows the typed words", ({ text }) =>
        text.includes("Heading one two three")
      );
    },
    {
      files: { "smoke.md": fixture },
      settings: {
        "window.autoDetectColorScheme": false,
        "workbench.colorTheme": "Default Light Modern",
        // Where the toggle goes; VS Code's own defaults are other themes.
        "workbench.preferredLightColorTheme": "Default Light Modern",
        "workbench.preferredDarkColorTheme": "Default Dark Modern",
      },
    }
  ),
};
