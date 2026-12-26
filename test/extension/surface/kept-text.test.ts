import { describe, expect, it, vi } from "vitest";
import { keptTextPlace, openKeptText } from "../../../src/extension/surface/kept-text.js";

describe("keptTextPlace", () => {
  const memento = (stored?: unknown) => {
    const values = new Map<string, unknown>(stored === undefined ? [] : [["quoll.place", stored]]);
    return {
      get: vi.fn((key: string) => values.get(key)),
      update: vi.fn(async (key: string, value: unknown) => void values.set(key, value)),
    };
  };

  it("is local outside a remote window and stores nothing", async () => {
    const state = memento();
    expect(await keptTextPlace(undefined, state)).toBe("local");
    expect(state.update).not.toHaveBeenCalled();
  });

  it("is one random id per remote workspace, kept for its next windows", async () => {
    const state = memento();
    const place = await keptTextPlace("ssh-remote", state);
    expect(place).toMatch(/^[0-9a-f]{32}$/);
    expect(await keptTextPlace("ssh-remote", state)).toBe(place);
    expect(await keptTextPlace("ssh-remote", memento())).not.toBe(place);
  });

  it("is missing when the id cannot be stored", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const state = memento();
    state.update.mockRejectedValue(new Error("no storage"));
    expect(await keptTextPlace("ssh-remote", state)).toBeUndefined();
    expect(log).toHaveBeenCalled();
    log.mockRestore();
  });
});

describe("openKeptText", () => {
  const setup = (open: (content: string) => Promise<unknown> = async () => undefined) => ({
    openUntitled: vi.fn(open),
    showWarning: vi.fn(),
    showError: vi.fn(),
  });
  const kept = { name: "notes/a.md", texts: ["one"], complete: true };
  const LEAD =
    "Quoll could not confirm that text typed in notes/a.md reached the file, so it kept a copy.";

  it("opens the text, says where it is, and confirms", async () => {
    const deps = setup();
    expect(await openKeptText(kept, deps)).toBe(true);
    expect(deps.openUntitled.mock.calls).toEqual([["one"]]);
    expect(deps.showWarning.mock.calls).toEqual([
      [`${LEAD} It is in an untitled tab, named after its first line.`],
    ]);
    expect(deps.showError).not.toHaveBeenCalled();
  });

  it("opens every text, oldest first, under one message", async () => {
    const deps = setup();
    expect(await openKeptText({ ...kept, texts: ["a", "b", "c"] }, deps)).toBe(true);
    expect(deps.openUntitled.mock.calls).toEqual([["a"], ["b"], ["c"]]);
    expect(deps.showWarning.mock.calls).toEqual([
      [`${LEAD} They are in untitled tabs, named after their first lines.`],
    ]);
  });

  it("says when the last typing may be missing", async () => {
    const deps = setup();
    await openKeptText({ ...kept, complete: false }, deps);
    expect(deps.showWarning.mock.calls[0]?.[0]).toBe(
      `${LEAD} It is in an untitled tab, named after its first line. The last typing in notes/a.md may be missing.`
    );
  });

  it("says only that the text is lost when there is none", async () => {
    const deps = setup();
    expect(await openKeptText({ ...kept, texts: [], complete: false }, deps)).toBe(true);
    expect(deps.openUntitled).not.toHaveBeenCalled();
    expect(deps.showWarning.mock.calls).toEqual([["Text typed in notes/a.md could not be kept."]]);
  });

  it("opens the other texts when one fails, but does not confirm", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const deps = setup((content) =>
      content === "a" ? Promise.reject(new Error("no tab")) : Promise.resolve()
    );
    expect(await openKeptText({ ...kept, texts: ["a", "b"] }, deps)).toBe(false);
    expect(deps.openUntitled).toHaveBeenCalledTimes(2);
    expect(deps.showWarning).not.toHaveBeenCalled();
    expect(deps.showError.mock.calls).toEqual([
      ["Quoll could not reopen the unsaved draft for notes/a.md."],
    ]);
    // The log is stored by VS Code, so it never carries the text.
    expect(JSON.stringify(log.mock.calls)).not.toContain('"a"');
    log.mockRestore();
  });

  it("opens a text while the one before it is still being opened, then tells once", async () => {
    const ended: string[] = [];
    let release = (): void => {};
    const deps = setup(async (content) => {
      if (content === "a") {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      }
      ended.push(content);
    });
    const done = openKeptText({ ...kept, texts: ["a", "b"] }, deps);
    await new Promise((resolve) => setTimeout(resolve));
    expect(deps.openUntitled.mock.calls).toEqual([["a"], ["b"]]);
    expect(ended).toEqual(["b"]);
    expect(deps.showWarning).not.toHaveBeenCalled();
    release();
    expect(await done).toBe(true);
    expect(deps.showWarning).toHaveBeenCalledTimes(1);
  });

  it("opens the other texts when one throws at once, but does not confirm", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const deps = setup((content) => {
      if (content === "a") {
        throw new Error("no editor");
      }
      return Promise.resolve();
    });
    expect(await openKeptText({ ...kept, texts: ["a", "b"] }, deps)).toBe(false);
    expect(deps.openUntitled.mock.calls).toEqual([["a"], ["b"]]);
    expect(deps.showError).toHaveBeenCalledTimes(1);
    log.mockRestore();
  });

  it("turns link brackets and line breaks of the name into spaces", async () => {
    const deps = setup();
    await openKeptText({ name: "[a](command:b)\r\n\u2028c.md", texts: [], complete: true }, deps);
    expect(deps.showWarning.mock.calls).toEqual([
      ["Text typed in  a (command:b)   c.md could not be kept."],
    ]);
  });
});
