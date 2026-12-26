// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type KeptText, MAX_KEPT_LENGTH } from "../../src/shared/protocol.js";
import { createTextKeeper, type TextKeeper } from "../../src/webview/kept-text.js";
import { createFakeLocks, type FakeLocks, installFakeLocks } from "./helpers/fake-locks.js";
import { MemoryStorage } from "./helpers/memory-storage.js";

const PREFIX = "quoll.kept.";

let local: MemoryStorage;
let session: MemoryStorage;
let locks: FakeLocks;
let removeLocks: () => void;
let keepers: TextKeeper[] = [];

const keptKeys = (storage: Storage) =>
  Array.from({ length: storage.length }, (_, i) => storage.key(i) ?? "").filter((key) =>
    key.startsWith(PREFIX)
  );
/** Every kept entry, wherever it lies. */
const entries = () =>
  [local, session].flatMap((storage) =>
    keptKeys(storage).map((key) => JSON.parse(storage.getItem(key) ?? "null"))
  );
/** What `localStorage` refuses from now on; "text" still lets the small note in. */
const refuse = (what: "nothing" | "text" | "all") => {
  local.refuses = (key, value) =>
    what === "all" || (what === "text" && key.startsWith(PREFIX) && !value.includes('"texts":[]'));
};

beforeEach(() => {
  vi.useFakeTimers();
  local = new MemoryStorage();
  session = new MemoryStorage();
  vi.spyOn(window, "localStorage", "get").mockImplementation(() => local);
  vi.spyOn(window, "sessionStorage", "get").mockImplementation(() => session);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  locks = createFakeLocks();
  removeLocks = installFakeLocks(locks);
});

afterEach(() => {
  for (const keeper of keepers) {
    keeper.dispose();
  }
  keepers = [];
  removeLocks();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function page(over: { place?: string | undefined; name?: string } = {}) {
  let texts: string[] = [];
  const sent: Array<{ id: string } & KeptText> = [];
  const canStore: boolean[] = [];
  const keeper = createTextKeeper({
    place: "local",
    name: "notes/a.md",
    ...over,
    unconfirmedTexts: () => texts,
    send: (id, kept) => {
      sent.push({ id, ...kept });
      return true;
    },
    onCanStore: (value) => canStore.push(value),
  });
  keepers.push(keeper);
  return {
    keeper,
    sent,
    canStore,
    /** The page's unconfirmed text is `next` from now on. */
    type: (...next: string[]) => {
      texts = next;
      keeper.noteChange();
    },
    /** The page ends, with its lock. */
    close: async () => {
      keeper.keepAtEnd();
      keeper.dispose();
      await settle();
    },
  };
}
const settle = () => vi.advanceTimersByTimeAsync(0);
const seconds = (n: number) => vi.advanceTimersByTimeAsync(n * 1000);
const otherWindow = () => session.clear();

describe("looking", () => {
  it("writes at the third look in a row, not before", async () => {
    const a = page();
    a.type("one");
    await seconds(2);
    expect(entries()).toEqual([]);
    await seconds(1);
    expect(entries()).toEqual([
      { place: "local", name: "notes/a.md", texts: ["one"], complete: false },
    ]);
  });

  it("counts anew after a look that found nothing", async () => {
    const a = page();
    a.type("one");
    await seconds(2);
    a.type();
    await seconds(1);
    a.type("two");
    await seconds(2);
    expect(entries()).toEqual([]);
  });

  it("writes every third second under steady typing, whole each time", async () => {
    const a = page();
    let text = "";
    const seen: string[] = [];
    for (let i = 0; i < 90; i++) {
      text += "x";
      a.type(text);
      await vi.advanceTimersByTimeAsync(100);
      const [entry] = entries();
      if (entry && entry.texts[0] !== seen.at(-1)) {
        seen.push(entry.texts[0]);
      }
    }
    expect(seen.map((t) => t.length)).toEqual([30, 60, 90]);
  });

  it("writes nothing again while the text stays the same", async () => {
    const a = page();
    a.type("one");
    await seconds(3);
    const writes = local.writes;
    await seconds(9);
    expect(local.writes).toBe(writes);
  });

  it("removes the entry once the text is confirmed, then stops looking", async () => {
    const a = page();
    a.type("one");
    await seconds(3);
    a.type();
    await seconds(1);
    expect(entries()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps no empty text and none twice", async () => {
    const a = page();
    a.type("one", "", "two", "one");
    await seconds(3);
    expect(entries()[0].texts).toEqual(["one", "two"]);
    a.type("");
    await seconds(1);
    expect(entries()).toEqual([]);
  });
});

describe("the end of the page", () => {
  it("keeps the last text as complete", async () => {
    const a = page();
    a.type("one");
    await a.close();
    expect(entries()).toEqual([
      { place: "local", name: "notes/a.md", texts: ["one"], complete: true },
    ]);
  });

  it("marks the same text complete when a look already kept it", async () => {
    const a = page();
    a.type("one");
    await seconds(3);
    await a.close();
    expect(entries()).toMatchObject([{ texts: ["one"], complete: true }]);
  });

  it("leaves nothing when all is confirmed", async () => {
    const a = page();
    a.type("one");
    await seconds(3);
    a.type();
    await a.close();
    expect(entries()).toEqual([]);
  });

  it("a page that never had unconfirmed text writes nothing", async () => {
    const a = page();
    await a.close();
    expect(entries()).toEqual([]);
  });
});

describe("a failed write", () => {
  it("leaves the older entry, at a look and at the end", async () => {
    const a = page();
    a.type("one");
    await seconds(3);
    refuse("text");
    a.type("one two");
    await seconds(3);
    expect(entries()).toMatchObject([{ texts: ["one"], complete: false }]);
    await a.close();
    expect(entries()).toMatchObject([{ texts: ["one"], complete: false }]);
  });

  it("leaves a note without text when no older entry stands", async () => {
    refuse("text");
    const a = page();
    a.type("one");
    await seconds(3);
    expect(entries()).toEqual([{ place: "local", name: "notes/a.md", texts: [], complete: false }]);
    // The note is no copy: the banner stays.
    expect(a.canStore).toEqual([false]);
  });

  it("knows from memory whether an older entry stands, not from the storage", async () => {
    const a = page();
    a.type("one");
    await seconds(3);
    const [key = ""] = keptKeys(local);
    local.removeItem(key);
    refuse("text");
    a.type("two");
    await seconds(3);
    expect(entries()).toEqual([]);
  });

  it("leaves a note after the older entry was removed, without sessionStorage too", async () => {
    vi.spyOn(window, "sessionStorage", "get").mockImplementation(() => {
      throw new DOMException("denied", "SecurityError");
    });
    const a = page();
    a.type("one");
    await seconds(3);
    a.type();
    await seconds(1);
    expect(keptKeys(local)).toEqual([]);
    refuse("text");
    a.type("two");
    await seconds(3);
    expect(entries()).toMatchObject([{ texts: [] }]);
  });

  it("counts too much text as a failed write", async () => {
    const a = page();
    a.type("a".repeat(MAX_KEPT_LENGTH), "b");
    await a.close();
    expect(entries()).toMatchObject([{ texts: [] }]);
    expect(a.canStore).toEqual([false]);
  });

  it("puts the note into sessionStorage only at the end, when localStorage refuses both", async () => {
    refuse("all");
    const a = page();
    a.type("one");
    await seconds(9);
    expect(entries()).toEqual([]);
    await a.close();
    expect(keptKeys(local)).toEqual([]);
    expect(entries()).toMatchObject([{ texts: [] }]);
  });

  it("puts no note anywhere when an older entry stands", async () => {
    const a = page();
    a.type("one");
    await seconds(3);
    refuse("all");
    a.type("two");
    await a.close();
    expect(keptKeys(session)).toEqual([]);
    expect(entries()).toMatchObject([{ texts: ["one"], complete: false }]);
  });

  it("a text refused by a look and accepted later replaces the note", async () => {
    refuse("text");
    const a = page();
    a.type("one");
    await seconds(3);
    refuse("nothing");
    await seconds(3);
    expect(entries()).toMatchObject([{ texts: ["one"] }]);
    expect(a.canStore).toEqual([false, true]);
    await a.close();

    const b = page();
    b.keeper.take(true);
    await settle();
    expect(b.sent).toMatchObject([{ texts: ["one"] }]);
    b.keeper.taken(b.sent[0]?.id ?? "", true);
    expect(entries()).toEqual([]);
  });

  it("delivers and removes a note from sessionStorage like any other", async () => {
    refuse("all");
    const a = page();
    a.type("one");
    await a.close();
    const b = page();
    b.keeper.take(false);
    await settle();
    expect(b.sent).toMatchObject([{ name: "notes/a.md", texts: [] }]);
    b.keeper.taken(b.sent[0]?.id ?? "", true);
    expect(entries()).toEqual([]);
  });

  it("does not throw when both storages refuse", async () => {
    refuse("all");
    session.refuses = (key) => key.startsWith(PREFIX);
    const a = page();
    a.type("one");
    await a.close();
    expect(entries()).toEqual([]);
  });
});

describe("whether the page can store", () => {
  it("tests one write at the start and leaves nothing of it", () => {
    const a = page();
    expect(a.canStore).toEqual([]);
    expect(local.length).toBe(0);
    refuse("all");
    expect(page().canStore).toEqual([false]);
  });

  it("cannot when the storage itself throws, and stays silent otherwise", async () => {
    vi.spyOn(window, "localStorage", "get").mockImplementation(() => {
      throw new DOMException("denied", "SecurityError");
    });
    const a = page();
    expect(a.canStore).toEqual([false]);
    a.type("one");
    await seconds(3);
    a.keeper.take(true);
    a.type();
    await seconds(1);
    await a.close();
  });

  it.each(["place", "locks"])("keeps, takes and sends nothing without %s", async (missing) => {
    const left = page();
    left.type("left");
    await left.close();
    if (missing === "locks") {
      installFakeLocks(undefined);
    }
    const a = page(missing === "place" ? { place: undefined } : {});
    expect(a.canStore).toEqual([false]);
    a.type("one");
    await seconds(3);
    a.keeper.take(true);
    await a.close();
    expect(a.sent).toEqual([]);
    expect(entries()).toMatchObject([{ texts: ["left"] }]);
  });
});

describe("taking", () => {
  async function leave(text: string, over: Parameters<typeof page>[0] = {}) {
    const dead = page(over);
    dead.type(text);
    await dead.close();
  }

  it("hands over the text of a page that ended, and removes it once taken", async () => {
    await leave("one");
    const b = page();
    b.keeper.take(false);
    await settle();
    expect(b.sent).toEqual([
      { id: expect.any(String), name: "notes/a.md", texts: ["one"], complete: true },
    ]);
    expect(entries()).toHaveLength(1);
    b.keeper.taken(b.sent[0]?.id ?? "", true);
    expect(entries()).toEqual([]);
  });

  it("leaves the text of a living page, and takes it after that page ended", async () => {
    const a = page();
    a.type("one");
    await seconds(3);
    const b = page();
    b.keeper.take(false);
    await settle();
    expect(b.sent).toEqual([]);
    await a.close();
    b.keeper.take(false);
    await settle();
    expect(b.sent).toMatchObject([{ texts: ["one"] }]);
  });

  it("never takes its own entry", async () => {
    const a = page();
    a.type("one");
    await seconds(3);
    locks.held.clear();
    a.keeper.take(true);
    await settle();
    expect(a.sent).toEqual([]);
  });

  it("takes text of another window only when told to", async () => {
    await leave("one");
    otherWindow();
    const b = page();
    b.keeper.take(false);
    await settle();
    expect(b.sent).toEqual([]);
    b.keeper.take(true);
    await settle();
    expect(b.sent).toHaveLength(1);
  });

  it("treats every window as another one when it has no window id", async () => {
    vi.spyOn(window, "sessionStorage", "get").mockImplementation(() => {
      throw new DOMException("denied", "SecurityError");
    });
    await leave("one");
    const b = page();
    b.keeper.take(false);
    await settle();
    expect(b.sent).toEqual([]);
    b.keeper.take(true);
    await settle();
    expect(b.sent).toHaveLength(1);
  });

  it("never takes text of another place", async () => {
    await leave("one", { place: "0123" });
    const b = page();
    b.keeper.take(true);
    await settle();
    expect(b.sent).toEqual([]);
  });

  it("skips an entry it cannot read", async () => {
    local.setItem(`${PREFIX}w.x`, "{");
    await leave("one");
    const b = page();
    b.keeper.take(true);
    await settle();
    expect(b.sent).toMatchObject([{ texts: ["one"] }]);
  });

  it("sends an entry once, and leaves it for another page when it was not taken", async () => {
    await leave("one");
    const b = page();
    const c = page();
    b.keeper.take(false);
    await settle();
    // One receiver at a time.
    c.keeper.take(false);
    await settle();
    expect(c.sent).toEqual([]);

    b.keeper.taken(b.sent[0]?.id ?? "", false);
    await settle();
    b.keeper.take(false);
    await settle();
    expect(b.sent).toHaveLength(1);
    c.keeper.take(false);
    await settle();
    expect(c.sent).toMatchObject([{ texts: ["one"] }]);
  });

  it("frees the entry 15 s after a missing answer, and still accepts a late one", async () => {
    await leave("one");
    const b = page();
    const c = page();
    b.keeper.take(false);
    await seconds(14);
    c.keeper.take(false);
    await settle();
    expect(c.sent).toEqual([]);
    await seconds(1);
    c.keeper.take(false);
    await settle();
    expect(c.sent).toHaveLength(1);
    b.keeper.taken(b.sent[0]?.id ?? "", true);
    expect(entries()).toEqual([]);
  });

  it("does not send what another page took while this one looked", async () => {
    await leave("one");
    const b = page();
    b.keeper.take(false);
    local.removeItem(keptKeys(local)[0] ?? "");
    await settle();
    expect(b.sent).toEqual([]);
  });

  it("ignores an answer for an entry it never sent", async () => {
    await leave("one");
    const id = keptKeys(local)[0]?.split(".").at(-1) ?? "";
    page().keeper.taken(id, true);
    expect(entries()).toHaveLength(1);
  });
});
