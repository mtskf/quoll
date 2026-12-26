// Keeps text that no host has confirmed, and hands the text of a page that ended
// to this page's host. A page can outlive its extension host, and end before the
// next one is up; what it kept then waits here for the next Quoll page.
// Host side: src/extension/surface/kept-text.ts.
//
// All Quoll pages of one webview origin share the storage, so:
//   - a page holds the Web Lock of its id while it lives. A free lock means that
//     its entry is final;
//   - the entry's key names its window, and the entry its `place`: see `take`.

import { type KeptText, MAX_KEPT_LENGTH } from "../shared/protocol.js";

/** `quoll.kept.<window>.<page>`: a `KeptEntry` as JSON. */
const ENTRY_PREFIX = "quoll.kept.";
const WINDOW_KEY = "quoll.window";
const LOOK_INTERVAL_MS = 1000;
/** Text still unconfirmed at this many looks in a row is stored, and at every
 *  so many after that. */
const LOOKS_PER_WRITE = 3;
const ANSWER_TIMEOUT_MS = 15_000;

type KeptEntry = KeptText & { place: string };
type Stored = Pick<KeptText, "texts" | "complete">;

/** Left when the text itself could not be stored: the user is told of the loss. */
const LOSS_NOTE: Stored = { texts: [], complete: false };

export type TextKeeperOptions = {
  /** Only a page of the same place may take this page's text (`keptTextPlace`).
   *  Missing: nothing may be kept. */
  place: string | undefined;
  /** The document's path, for messages. */
  name: string;
  /** Every text that the host may lack, now. */
  unconfirmedTexts: () => string[];
  /** Hand kept text to the host; false when it could not be sent. */
  send: (id: string, kept: KeptText) => boolean;
  /** Called when it changes whether this page can store its text; starts true. */
  onCanStore: (canStore: boolean) => void;
};

export type TextKeeper = {
  /** Text may be unconfirmed from now on: look each second until none is. */
  noteChange: () => void;
  /** The page is ending: keep what is unconfirmed right now. */
  keepAtEnd: () => void;
  /** The host has just spoken, so it can take text: look for pages that ended.
   *  Those of another window count only for a page that is starting. Else a page
   *  elsewhere would take the text before the window that restarts does. */
  take: (alsoOtherWindows: boolean) => void;
  /** The host's answer to `send`. */
  taken: (id: string, ok: boolean) => void;
  dispose: () => void;
};

const lockName = (id: string): string => `quoll.page.${id}`;

const sameTexts = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((text, i) => text === b[i]);

/** Storage access can throw, even the mere read of `window.localStorage`. */
export function attempt<T>(what: string, run: () => T): T | undefined {
  try {
    return run();
  } catch (err) {
    console.error(`[quoll] could not ${what}`, err);
    return undefined;
  }
}

const LOCAL = (): Storage => window.localStorage;
const SESSION = (): Storage => window.sessionStorage;
/** The loss note lies in `sessionStorage` when `localStorage` refused it too. */
const STORAGES = [LOCAL, SESSION];

/** Returns the storages that let it be removed; one may be out of reach. */
const removeEntry = (key: string): Array<() => Storage> =>
  STORAGES.filter((storage) =>
    attempt("remove kept text", () => {
      storage().removeItem(key);
      return true;
    })
  );

function entryKeys(): string[] {
  return STORAGES.flatMap(
    (storage) =>
      attempt("list kept text", () => {
        const found = storage();
        return Array.from({ length: found.length }, (_, i) => found.key(i) ?? "");
      }) ?? []
  ).filter((key) => key.startsWith(ENTRY_PREFIX));
}

function readEntry(key: string): KeptEntry | null {
  for (const storage of STORAGES) {
    const json = attempt("read kept text", () => storage().getItem(key));
    if (json) {
      return attempt("parse kept text", () => JSON.parse(json) as KeptEntry) ?? null;
    }
  }
  return null;
}

/** One id for all pages of a window, also after a reload. "" when there is none:
 *  this page then belongs to no window. */
function windowId(): string {
  const found = attempt("name this window", () => {
    const known = window.sessionStorage.getItem(WINDOW_KEY);
    if (known !== null) {
      return known;
    }
    const id = crypto.randomUUID();
    window.sessionStorage.setItem(WINDOW_KEY, id);
    return id;
  });
  return found ?? "";
}

const INERT: TextKeeper = {
  noteChange() {},
  keepAtEnd() {},
  take() {},
  taken() {},
  dispose() {},
};

export function createTextKeeper(opts: TextKeeperOptions): TextKeeper {
  const { place, name } = opts;
  const locks: LockManager | undefined = navigator.locks;
  if (place === undefined || locks === undefined) {
    opts.onCanStore(false);
    return INERT;
  }
  const ownId = crypto.randomUUID();
  const ownWindow = windowId();
  const ownKey = `${ENTRY_PREFIX}${ownWindow}.${ownId}`;

  let endPage = (): void => {};
  attempt("hold the lock of this page", () => {
    const held = new Promise<void>((resolve) => {
      endPage = resolve;
    });
    locks
      .request(lockName(ownId), () => held)
      .catch((err: unknown) => console.error("[quoll] lost the lock of this page", err));
  });

  let canStore = true;
  const setCanStore = (value: boolean): void => {
    if (value !== canStore) {
      canStore = value;
      opts.onCanStore(value);
    }
  };
  setCanStore(
    attempt("store text", () => {
      const key = `quoll.test.${ownId}`;
      window.localStorage.setItem(key, ownId);
      window.localStorage.removeItem(key);
      return true;
    }) ?? false
  );

  // What this page's entry holds. From memory, never read back from the storage:
  // a storage that fails would make an older text look absent, and the loss note
  // would take its place.
  let stored: (Stored & { storage: () => Storage }) | null = null;
  const store = (storage: () => Storage, kept: Stored): boolean =>
    attempt("store unconfirmed text", () => {
      const entry: KeptEntry = { place, name, ...kept };
      storage().setItem(ownKey, JSON.stringify(entry));
      stored = { ...kept, storage };
      return true;
    }) ?? false;

  // A failed write leaves the older entry, which is worth more than a note.
  const keep = (texts: string[], atEnd: boolean): void => {
    if (stored?.complete === atEnd && sameTexts(stored.texts, texts)) {
      return;
    }
    const fits = texts.reduce((length, text) => length + text.length, 0) <= MAX_KEPT_LENGTH;
    const ok = fits && store(LOCAL, { texts, complete: atEnd });
    setCanStore(ok);
    if (ok || stored !== null) {
      return;
    }
    // `sessionStorage` only at the end: written earlier, the note could stand
    // beside a text stored later, and be delivered in its place.
    if (!store(LOCAL, LOSS_NOTE) && atEnd) {
      store(SESSION, LOSS_NOTE);
    }
  };

  const unconfirmed = (): string[] =>
    [...new Set(opts.unconfirmedTexts())].filter((text) => text !== "");
  const forget = (): void => {
    if (stored !== null && removeEntry(ownKey).includes(stored.storage)) {
      stored = null;
    }
  };

  let looks = 0;
  let timer: ReturnType<typeof setInterval> | undefined;
  const stopLooking = (): void => {
    clearInterval(timer);
    timer = undefined;
    looks = 0;
  };
  const look = (): void => {
    const texts = unconfirmed();
    if (texts.length === 0) {
      stopLooking();
      forget();
      return;
    }
    looks++;
    if (looks % LOOKS_PER_WRITE === 0) {
      keep(texts, false);
    }
  };

  /** Entries this page sent, each once: a host that fails must not say so again
   *  at every look. The value ends the wait for the answer. */
  const sent = new Map<string, { key: string; answered: () => void }>();
  const handOver = async (key: string, id: string): Promise<void> => {
    if (readEntry(key)?.place !== place) {
      return;
    }
    await locks.request(lockName(id), { ifAvailable: true }, async (lock) => {
      // Read again: another page may have taken the entry meanwhile.
      const entry = lock === null || sent.has(id) ? null : readEntry(key);
      if (entry === null) {
        return;
      }
      // The lock keeps other pages off until the answer, but not for longer than
      // this: a host that failed or died must not hold the text back.
      await new Promise<void>((resolve) => {
        const timeout = setTimeout(resolve, ANSWER_TIMEOUT_MS);
        const answered = (): void => {
          clearTimeout(timeout);
          resolve();
        };
        sent.set(id, { key, answered });
        const { name, texts, complete } = entry;
        if (!opts.send(id, { name, texts, complete })) {
          answered();
        }
      });
    });
  };

  return {
    noteChange() {
      timer ??= setInterval(look, LOOK_INTERVAL_MS);
    },
    keepAtEnd() {
      const texts = unconfirmed();
      if (texts.length === 0) {
        forget();
      } else {
        keep(texts, true);
      }
    },
    take(alsoOtherWindows) {
      for (const key of entryKeys()) {
        const [entryWindow = "", id = ""] = key.slice(ENTRY_PREFIX.length).split(".");
        const sameWindow = ownWindow !== "" && entryWindow === ownWindow;
        if (id === ownId || sent.has(id) || !(sameWindow || alsoOtherWindows)) {
          continue;
        }
        handOver(key, id).catch((err: unknown) =>
          console.error("[quoll] could not hand over kept text", err)
        );
      }
    },
    taken(id, ok) {
      const entry = sent.get(id);
      if (entry === undefined) {
        return;
      }
      // Also when the answer is late: every text is in an untitled document.
      if (ok) {
        removeEntry(entry.key);
      }
      entry.answered();
    },
    dispose() {
      stopLooking();
      endPage();
    },
  };
}
