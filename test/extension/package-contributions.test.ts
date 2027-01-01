import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
const english = JSON.parse(
  readFileSync(new URL("../../package.nls.json", import.meta.url), "utf8")
) as Record<string, string>;

describe("package.json contributions — quoll.toggleEditor", () => {
  it("declares the toggle command", () => {
    const ids = pkg.contributes.commands.map((c: { command: string }) => c.command);
    expect(ids).toContain("quoll.toggleEditor");
  });

  it("activates on the toggle command", () => {
    expect(pkg.activationEvents).toContain("onCommand:quoll.toggleEditor");
  });

  it("activates when a document of any language opens, so the tab key below exists before the first toggle", () => {
    // Not `onLanguage:markdown`: VS Code gives SKILL.md, *.prompt.md and other
    // `.md` files languages of their own, and that list is not ours to track.
    expect(pkg.activationEvents).toContain("onLanguage");
  });

  it("binds Ctrl/Cmd+Alt+E to the toggle while a markdown text tab is shown (reverse context)", () => {
    const kbs = pkg.contributes.keybindings.filter(
      (k: { command: string }) => k.command === "quoll.toggleEditor"
    );
    // Exactly ONE binding — the reverse (text→Quoll). Forward is the CM keymap;
    // a forward workbench binding would double-fire and bounce.
    expect(kbs).toHaveLength(1);
    expect(kbs[0].key).toBe("ctrl+alt+e");
    expect(kbs[0].mac).toBe("cmd+alt+e");
    // Two arms. The first needs no activated extension. It matches the file name,
    // not `editorLangId`, for the reason above, and ignores case like
    // isMarkdownTextInput does. Not `resourceExtname`: it is empty for a file
    // named just `.md`. The second covers focus outside the text:
    // `quoll.markdownTextTabActive` is ours (markdown-text-tab.ts),
    // and `!inputFocus` also keeps it out of the text editor itself, so the arms
    // never overlap. `!activeCustomEditorId` closes the moment after a swap when
    // Quoll is already active but the host has not cleared our key yet.
    expect(kbs[0].when).toBe(
      "resourceFilename =~ /\\.md$/i && editorTextFocus && !inDiffEditor || " +
        "quoll.markdownTextTabActive && !activeCustomEditorId && !inputFocus && !terminalFocus && " +
        "(filesExplorerFocus || !sideBarFocus && !panelFocus && !auxiliaryBarFocus)"
    );
  });
});

describe("package.json contributions — quoll.format keybindings", () => {
  // The five chords (Cmd+B/I/E/K, Cmd+Shift+X) collide with workbench
  // shortcuts (toggle sidebar, Explorer/Search actions, chord prefix). The
  // custom-editor key alone stays true while focus sits in the sidebar, panel,
  // auxiliary bar or a workbench input, so each binding must yield there.
  // Keys verified present in the pinned VS Code 1.94.0 workbench bundle.
  const FOCUS_GATE =
    "activeCustomEditorId == 'quoll.editMarkdown' && !sideBarFocus && !panelFocus && !auxiliaryBarFocus && !inputFocus";

  it("binds exactly the five format actions, each gated off non-editor focus", () => {
    const kbs = pkg.contributes.keybindings
      .filter((k: { command: string }) => k.command === "quoll.format")
      .map((k: { args: string; key: string; mac: string; when: string }) => ({
        args: k.args,
        key: k.key,
        mac: k.mac,
        when: k.when,
      }));
    expect(kbs).toEqual([
      { args: "bold", key: "ctrl+b", mac: "cmd+b", when: FOCUS_GATE },
      { args: "italic", key: "ctrl+i", mac: "cmd+i", when: FOCUS_GATE },
      { args: "code", key: "ctrl+e", mac: "cmd+e", when: FOCUS_GATE },
      { args: "strike", key: "ctrl+shift+x", mac: "cmd+shift+x", when: FOCUS_GATE },
      { args: "link", key: "ctrl+k", mac: "cmd+k", when: FOCUS_GATE },
    ]);
  });
});

describe("package.json contributions — Command Palette visibility", () => {
  const paletteMenus = (pkg.contributes.menus.commandPalette ?? []) as Array<{
    command: string;
    when: string;
  }>;

  it("hides quoll.format from the palette (it is meaningless without an args value)", () => {
    // Every quoll.format invocation carries an `args` action; only the five
    // keybindings supply one. A palette entry could therefore never do
    // anything, so it must not be offered.
    const entry = paletteMenus.find((m) => m.command === "quoll.format");
    expect(entry).toBeDefined();
    expect(entry?.when).toBe("false");
  });

  it("declares quoll.pastePlain with the plain paste title", () => {
    const entry = pkg.contributes.commands.find(
      (c: { command: string }) => c.command === "quoll.pastePlain"
    );
    expect(entry).toBeDefined();
    expect(english[entry?.title.slice(1, -1)]).toBe("Quoll: Paste as Plain Text");
  });

  it("binds Ctrl/Cmd+Shift+V exactly once in the Quoll editor context", () => {
    const kbs = pkg.contributes.keybindings.filter(
      (k: { command: string }) => k.command === "quoll.pastePlain"
    );
    expect(kbs).toHaveLength(1);
    expect(kbs[0].key).toBe("ctrl+shift+v");
    expect(kbs[0].mac).toBe("cmd+shift+v");
    expect(kbs[0].when).toBe(
      "activeCustomEditorId == 'quoll.editMarkdown' && !terminalFocus && !inputFocus"
    );
  });

  it("hides quoll.pastePlain from the palette", () => {
    const entry = paletteMenus.find((m) => m.command === "quoll.pastePlain");
    expect(entry).toBeDefined();
    expect(entry?.when).toBe("false");
  });

  it("keeps quoll.formatDocument in the palette (it is the command's only entry point)", () => {
    // No keybinding contributes it, so hiding it would strand the feature. It
    // stays discoverable and explains itself when no Quoll panel is active.
    // Absence of an entry is what makes it visible (VS Code's default-visible
    // rule applies only when no entry matches) — so the absence assertion below
    // is equally satisfied by the whole commandPalette block disappearing.
    // These two pin that the block is really there for it to be absent FROM.
    expect(Array.isArray(pkg.contributes.menus?.commandPalette)).toBe(true);
    expect(paletteMenus.length).toBeGreaterThan(0);

    const entry = paletteMenus.find((m) => m.command === "quoll.formatDocument");
    expect(entry).toBeUndefined();
  });
});

interface CommandContribution {
  command: string;
  title: string;
  icon?: { light: string; dark: string };
}

interface MenuContribution {
  command: string;
  group: string;
  when: string;
}

describe("package.json contributions — editor title-bar toggle buttons", () => {
  const commandsById = new Map<string, CommandContribution>(
    (pkg.contributes.commands as CommandContribution[]).map((c) => [c.command, c])
  );
  const titleMenus = pkg.contributes.menus["editor/title"] as MenuContribution[];

  it("declares the reopen-in-text command with the file-code icon", () => {
    const cmd = commandsById.get("quoll.reopenInTextEditor");
    expect(cmd).toBeDefined();
    expect(cmd?.icon).toEqual({
      light: "media/icons/file-code-light.svg",
      dark: "media/icons/file-code-dark.svg",
    });
  });

  it("gives quoll.editWith the cat icon (reused for the into-Quoll direction)", () => {
    const cmd = commandsById.get("quoll.editWith");
    expect(cmd?.icon).toEqual({
      light: "media/icons/cat-light.svg",
      dark: "media/icons/cat-dark.svg",
    });
  });

  it("activates on the reopen-in-text command", () => {
    expect(pkg.activationEvents).toContain("onCommand:quoll.reopenInTextEditor");
  });

  it("shows the cat (into-Quoll) button on a markdown text editor, not on Quoll or a diff", () => {
    const entry = titleMenus.find((m) => m.command === "quoll.editWith");
    expect(entry).toBeDefined();
    expect(entry?.group).toBe("navigation");
    expect(entry?.when).toBe(
      "resourceExtname == '.md' && !activeCustomEditorId && !isInDiffEditor"
    );
  });

  it("shows the file-code (into-Text) button only when the Quoll editor is active", () => {
    const entry = titleMenus.find((m) => m.command === "quoll.reopenInTextEditor");
    expect(entry).toBeDefined();
    expect(entry?.group).toBe("navigation");
    expect(entry?.when).toBe("activeCustomEditorId == 'quoll.editMarkdown'");
  });

  it("wires exactly the two toggle buttons into editor/title", () => {
    const cmds = titleMenus.map((m) => m.command).sort();
    expect(cmds).toEqual(["quoll.editWith", "quoll.reopenInTextEditor"]);
  });
});
