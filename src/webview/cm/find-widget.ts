// In-editor find & replace, shaped like VS Code's own find widget: a floating
// box in the top-right corner with a collapsible replace row, option toggles
// inside the Find field, and a match count.
//
// Only the PANEL is Quoll's. The query (`SearchQuery` / `setSearchQuery`), the
// find / replace commands and the match highlighting are @codemirror/search's,
// so a replace stays an ordinary transaction on the normal edit-sync path. The
// panel honours the same contract as the stock one: the `main-field` attribute
// (openSearchPanel focuses it), the "search-panel" key scope, and mirroring a
// `setSearchQuery` that comes from elsewhere.
//
// Colours and layout: quollSearchPanelTheme (cm/theme.ts).

import {
  closeSearchPanel,
  findNext,
  findPrevious,
  getSearchQuery,
  openSearchPanel,
  replaceAll,
  replaceNext,
  SearchQuery,
  search,
  searchKeymap,
  selectMatches,
  setSearchQuery,
} from "@codemirror/search";
import { type EditorState, type Extension, Prec, StateEffect } from "@codemirror/state";
import {
  type Command,
  EditorView,
  type KeyBinding,
  keymap,
  type Panel,
  runScopeHandlers,
  type ViewUpdate,
} from "@codemirror/view";

import { t, translated } from "../l10n.js";
import { MatchCounter, type MatchResult } from "./find-match-counter.js";

const WIDGET_CLASS = "quoll-find-widget";
const ERROR_ID = "quoll-find-error";

/** Shown when Alt+Enter hits selectMatches' own limit of 1,000. */
const SELECT_LIMIT_NOTICE = t("Too many matches to select (limit: 1,000)");

/** Expand the replace row of the open widget and focus the named field. */
const showReplaceRow = StateEffect.define<"find" | "replace">();

const SVG_NS = "http://www.w3.org/2000/svg";

/** Quoll's own 16px stroke icons. createElementNS, never innerHTML (the src/**
 *  invariant enforced by test/markdown/url-choke-point.test.ts). */
const ICON_PATHS = {
  chevron: "M6 3.5 10.5 8 6 12.5",
  previous: "M8 13V3M3.5 7.5 8 3l4.5 4.5",
  next: "M8 3v10M3.5 8.5 8 13l4.5-4.5",
  close: "m4 4 8 8M12 4l-8 8",
  replace: "M2.5 2.5h5v4h-5zM8.5 9.5h5v4h-5zM4.5 9v2.5h2M5.5 10l1.5 1.5L5.5 13",
  replaceAll: "M2.5 1.5h5v3h-5zM8.5 6.5h5v3h-5zM8.5 11.5h5v3h-5zM4.5 7v6H7M4.5 8H7",
} as const;

function createIcon(name: keyof typeof ICON_PATHS): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("width", "16");
  svg.setAttribute("height", "16");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.2");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("d", ICON_PATHS[name]);
  svg.appendChild(path);
  return svg;
}

function createDiv(className: string, ...children: Node[]): HTMLDivElement {
  const div = document.createElement("div");
  div.className = className;
  div.append(...children);
  return div;
}

function createButton(
  label: string,
  title: string,
  content: Node | string,
  onClick: () => void
): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "quoll-find-button";
  button.title = title;
  button.setAttribute("aria-label", label);
  button.append(content);
  // Keep focus where it is (a field, or the document) so typing continues.
  button.addEventListener("mousedown", (e) => e.preventDefault());
  button.addEventListener("click", onClick);
  return button;
}

/** Why the regexp does not compile, or null. Same flags as @codemirror/search, whose
 *  `SearchQuery.valid` only says whether it does. The browser gives its reason in
 *  English only, so a translated page says just that the regexp is invalid. */
function regexpError(query: SearchQuery): string | null {
  if (!query.regexp || !query.search || query.valid) {
    return null;
  }
  if (!translated) {
    try {
      new RegExp(query.search, "gmu");
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  }
  return t("Invalid regular expression");
}

/** Run a search command without losing the replacement. All of them open the
 *  panel when the query is not valid, and openSearchPanel rebuilds the query from
 *  the selection with an empty `replace`: a Replace all after that would delete
 *  the matches. */
function keepReplacement(command: Command): Command {
  return (view) => {
    const { replace } = getSearchQuery(view.state);
    const handled = command(view);
    const query = getSearchQuery(view.state);
    if (replace && !query.replace) {
      const { search: term, caseSensitive, literal, regexp, wholeWord } = query;
      view.dispatch({
        effects: setSearchQuery.of(
          new SearchQuery({ search: term, replace, caseSensitive, literal, regexp, wholeWord })
        ),
      });
    }
    return handled;
  };
}

const findNextMatch = keepReplacement(findNext);
const findPreviousMatch = keepReplacement(findPrevious);
const replaceNextMatch = keepReplacement(replaceNext);
const replaceAllMatches = keepReplacement(replaceAll);

type QueryOption = "caseSensitive" | "wholeWord" | "regexp";

class FindWidget implements Panel {
  readonly dom: HTMLElement;
  readonly top = true;
  private query: SearchQuery;
  private readonly findField: HTMLInputElement;
  private readonly replaceField: HTMLInputElement;
  private readonly options: Record<QueryOption, HTMLButtonElement>;
  private readonly replaceToggle: HTMLButtonElement;
  private readonly replaceRow: HTMLElement;
  private readonly countEl: HTMLElement;
  private readonly errorEl: HTMLElement;
  private readonly noticeEl: HTMLElement;
  /** Follows the layout changes the widget does not make itself (the editor
   *  column getting narrower stacks the controls). */
  private readonly resizeObserver = new ResizeObserver(() => this.syncReserve());
  private readonly counter = new MatchCounter((result) => {
    this.matches = result;
    this.renderCount(this.view.state);
  });
  private matches: MatchResult | null = null;
  /** Height added above the document so its first line can clear the widget. */
  private reserved = 0;
  /** Scroll still owed for a grown reserve (see syncReserve). */
  private owedScroll = 0;

  constructor(private readonly view: EditorView) {
    this.query = getSearchQuery(view.state);

    this.findField = this.createField(t("Find"));
    this.findField.setAttribute("main-field", "true");
    this.replaceField = this.createField(t("Replace"));
    this.options = {
      caseSensitive: this.createOption("caseSensitive", t("Match case"), "Aa"),
      wholeWord: this.createOption("wholeWord", t("Match whole word"), "ab"),
      regexp: this.createOption("regexp", t("Use regular expression"), ".*"),
    };
    this.options.wholeWord.classList.add("quoll-find-whole-word");

    this.countEl = createDiv("quoll-find-count");
    this.countEl.setAttribute("role", "status");
    this.errorEl = createDiv("quoll-find-error");
    this.errorEl.id = ERROR_ID;
    this.noticeEl = createDiv("quoll-find-notice");
    this.noticeEl.setAttribute("role", "status");

    this.replaceToggle = createButton(
      t("Toggle replace"),
      t("Toggle replace"),
      createIcon("chevron"),
      () => this.setReplaceOpen(this.replaceRow.hidden !== false)
    );
    this.replaceToggle.classList.add("quoll-find-replace-toggle");

    const findRow = createDiv(
      "quoll-find-row",
      createDiv(
        "quoll-find-field",
        this.findField,
        createDiv(
          "quoll-find-options",
          this.options.caseSensitive,
          this.options.wholeWord,
          this.options.regexp
        ),
        this.errorEl
      ),
      createDiv(
        "quoll-find-actions",
        this.countEl,
        createButton(
          t("Previous match"),
          t("Previous match (Shift+Enter)"),
          createIcon("previous"),
          () => findPreviousMatch(view)
        ),
        createButton(t("Next match"), t("Next match (Enter)"), createIcon("next"), () =>
          findNextMatch(view)
        ),
        createButton(t("Close"), t("Close (Escape)"), createIcon("close"), () =>
          closeSearchPanel(view)
        )
      )
    );
    this.replaceRow = createDiv(
      "quoll-find-row quoll-find-replace-row",
      createDiv("quoll-find-field", this.replaceField),
      createDiv(
        "quoll-find-actions",
        createButton(t("Replace next match"), t("Replace (Enter)"), createIcon("replace"), () =>
          replaceNextMatch(view)
        ),
        createButton(t("Replace all"), t("Replace all"), createIcon("replaceAll"), () =>
          replaceAllMatches(view)
        )
      )
    );

    this.dom = createDiv(WIDGET_CLASS, this.replaceToggle, findRow, this.replaceRow, this.noticeEl);
    this.dom.setAttribute("role", "search");
    this.dom.setAttribute("aria-label", t("Find and replace"));
    this.dom.addEventListener("keydown", (e) => this.onKeydown(e));

    this.replaceToggle.hidden = view.state.readOnly;
    this.setReplaceOpen(false);
    this.renderQuery();
    this.recount(view.state);
  }

  mount(): void {
    this.findField.focus();
    this.findField.select();
    this.syncReserve();
    this.resizeObserver.observe(this.dom);
  }

  update(update: ViewUpdate): void {
    let queryChanged = false;
    let focusField: HTMLInputElement | null = null;
    for (const tr of update.transactions) {
      for (const effect of tr.effects) {
        if (effect.is(setSearchQuery) && !effect.value.eq(this.query)) {
          this.query = effect.value;
          queryChanged = true;
        } else if (effect.is(showReplaceRow)) {
          focusField = effect.value === "find" ? this.findField : this.replaceField;
        }
      }
    }
    const { readOnly } = update.state;
    if (readOnly !== update.startState.readOnly) {
      this.replaceToggle.hidden = readOnly;
      if (readOnly) {
        this.setReplaceOpen(false);
      }
    }
    if (focusField && !readOnly) {
      this.setReplaceOpen(true);
      focusField.focus();
      focusField.select();
    }
    if (queryChanged) {
      this.renderQuery();
    }
    if (queryChanged || update.docChanged || update.selectionSet) {
      this.setNotice("");
    }
    if (queryChanged || update.docChanged) {
      this.recount(update.state);
    } else if (update.selectionSet) {
      this.renderCount(update.state);
    }
  }

  destroy(): void {
    this.counter.cancel();
    this.resizeObserver.disconnect();
    this.setReserve(0);
  }

  private createField(label: string): HTMLInputElement {
    const input = document.createElement("input");
    input.type = "text";
    input.className = "quoll-find-input";
    input.placeholder = label;
    input.spellcheck = false;
    input.autocomplete = "off";
    input.setAttribute("aria-label", label);
    input.addEventListener("input", () => this.commit());
    return input;
  }

  private createOption(option: QueryOption, label: string, text: string): HTMLButtonElement {
    const button = createButton(label, label, text, () =>
      this.commit({ [option]: !this.query[option] })
    );
    button.classList.add("quoll-find-option");
    return button;
  }

  private commit(changed: Partial<Record<QueryOption, boolean>> = {}): void {
    const { caseSensitive, wholeWord, regexp } = this.query;
    const query = new SearchQuery({
      search: this.findField.value,
      replace: this.replaceField.value,
      caseSensitive,
      wholeWord,
      regexp,
      ...changed,
    });
    if (!query.eq(this.query)) {
      // update() picks it up, exactly as it does a query set from elsewhere.
      this.view.dispatch({ effects: setSearchQuery.of(query) });
    }
  }

  private onKeydown(e: KeyboardEvent): void {
    // Enter / Escape during an IME composition belong to the IME.
    if (e.isComposing) {
      return;
    }
    if (runScopeHandlers(this.view, e, "search-panel")) {
      e.preventDefault();
      return;
    }
    if (e.key !== "Enter" || (e.target !== this.findField && e.target !== this.replaceField)) {
      return;
    }
    e.preventDefault();
    if (e.altKey) {
      this.selectAllMatches();
    } else if (e.target === this.replaceField) {
      replaceNextMatch(this.view);
    } else {
      (e.shiftKey ? findPreviousMatch : findNextMatch)(this.view);
    }
  }

  private selectAllMatches(): void {
    if (!this.query.valid) {
      return;
    }
    if (selectMatches(this.view)) {
      // The point of selecting every match is to edit them all.
      this.view.focus();
    } else if (!this.query.getCursor(this.view.state).next().done) {
      // There are matches, so it was the limit. Asked of the document, not of
      // the count, which may still be running.
      this.setNotice(SELECT_LIMIT_NOTICE);
    }
  }

  private setNotice(text: string): void {
    this.noticeEl.textContent = text;
    this.syncTooltip();
  }

  /** A very narrow widget has no room for the message on show (theme.ts), so
   *  the field's tooltip carries it too. Never both: any edit of the query
   *  clears the notice, and an invalid query cannot raise one. */
  private syncTooltip(): void {
    this.findField.title = this.errorEl.textContent || this.noticeEl.textContent || "";
  }

  private setReplaceOpen(open: boolean): void {
    if (!open && this.replaceRow.contains(document.activeElement)) {
      this.findField.focus();
    }
    this.replaceRow.hidden = !open;
    this.replaceToggle.setAttribute("aria-expanded", String(open));
    this.syncReserve();
  }

  private renderQuery(): void {
    // Assigning an equal value would still move the caret in the field.
    if (this.findField.value !== this.query.search) {
      this.findField.value = this.query.search;
    }
    if (this.replaceField.value !== this.query.replace) {
      this.replaceField.value = this.query.replace;
    }
    for (const option of ["caseSensitive", "wholeWord", "regexp"] as const) {
      this.options[option].setAttribute("aria-pressed", String(this.query[option]));
    }
    const error = regexpError(this.query);
    this.errorEl.textContent = error ?? "";
    if (error === null) {
      this.findField.removeAttribute("aria-invalid");
      this.findField.removeAttribute("aria-describedby");
    } else {
      this.findField.setAttribute("aria-invalid", "true");
      this.findField.setAttribute("aria-describedby", ERROR_ID);
    }
    this.syncTooltip();
  }

  private recount(state: EditorState): void {
    // While a long document is being counted the previous text stays up.
    this.matches = null;
    this.counter.start(state, this.query);
  }

  private renderCount(state: EditorState): void {
    if (!this.matches) {
      return;
    }
    const { total, capped, indexOf } = this.matches;
    const { from, to } = state.selection.main;
    const index = indexOf(from, to);
    const position = index < 0 ? "?" : index + 1;
    let text = t("No results");
    if (total > 0) {
      text = capped ? t("{0} of {1}+", position, total) : t("{0} of {1}", position, total);
    }
    // A live region: writing the same text again could re-announce it.
    if (this.countEl.textContent !== text) {
      this.countEl.textContent = text;
    }
    this.dom.classList.toggle("quoll-find-no-results", total === 0 && this.query.search !== "");
  }

  /** Match the space above the document to the widget's current height, without
   *  moving the text the user is looking at. */
  private syncReserve(): void {
    if (!this.dom.isConnected) {
      return;
    }
    const { scrollDOM } = this.view;
    this.setReserve(
      Math.max(0, this.dom.getBoundingClientRect().bottom - scrollDOM.getBoundingClientRect().top)
    );
  }

  private setReserve(height: number): void {
    const { view } = this;
    const { scrollDOM } = view;
    const growth = height - this.reserved;
    this.reserved = height;
    // At the very top the text moves down instead, which is what uncovers it.
    const scrolled = scrollDOM.scrollTop > 0;
    if (growth < 0) {
      // Scroll before shrinking: afterwards the browser may already have clamped.
      const settled = Math.min(this.owedScroll, -growth);
      this.owedScroll -= settled;
      if (scrolled) {
        scrollDOM.scrollTop += growth + settled;
      }
    }
    scrollDOM.style.paddingTop = height > 0 ? `${height}px` : "";
    if (growth <= 0 || !scrolled) {
      return;
    }
    // Layout cannot be read through the view during an update; the measure runs
    // before the next paint, so the shift is never visible.
    this.owedScroll += growth;
    view.requestMeasure({
      key: this,
      read: () => {
        const caret = view.coordsAtPos(view.state.selection.main.head);
        if (!caret) {
          return false;
        }
        // Would scrolling by the full amount put the selection under the widget?
        const box = this.dom.getBoundingClientRect();
        const top = caret.top - this.owedScroll;
        const bottom = caret.bottom - this.owedScroll;
        return top < box.bottom && bottom > scrollDOM.getBoundingClientRect().top;
      },
      write: (covered) => {
        if (!covered) {
          scrollDOM.scrollTop += this.owedScroll;
        }
        this.owedScroll = 0;
      },
    });
  }
}

const seedAndOpen = keepReplacement(openSearchPanel);

/** Open the widget on Find. From the document the selection becomes the search
 *  term; from inside the widget the query the user is building stays as it is. */
const openFind: Command = (view) => {
  const active = view.root.activeElement;
  const field = active
    ?.closest(`.${WIDGET_CLASS}`)
    ?.querySelector<HTMLInputElement>("[main-field]");
  if (!field) {
    return seedAndOpen(view);
  }
  field.focus();
  field.select();
  return true;
};

/** Open the widget with its replace row. As in VS Code, focus goes to Replace
 *  when the term is already there: from the selection, or typed in Find. */
const openReplace: Command = (view) => {
  const inWidget = view.root.activeElement?.closest(`.${WIDGET_CLASS}`) != null;
  const seeded = inWidget || !view.state.selection.main.empty;
  openFind(view);
  if (!view.state.readOnly) {
    const hasTerm = seeded && getSearchQuery(view.state).search !== "";
    view.dispatch({ effects: showReplaceRow.of(hasTerm ? "replace" : "find") });
  }
  return true;
};

/** VS Code's own chords. No macOS Ctrl-H: there it is the system-wide
 *  delete-backward, which defaultKeymap implements. */
const openReplaceBinding: KeyBinding = {
  mac: "Cmd-Alt-f",
  win: "Ctrl-h",
  linux: "Ctrl-h",
  run: openReplace,
  scope: "editor search-panel",
  preventDefault: true,
};

/** searchKeymap with Quoll's open command, and with every command that can fall
 *  back to opening the panel keeping the replacement. */
const findKeymap: readonly KeyBinding[] = searchKeymap.map((binding) => ({
  ...binding,
  run: binding.run === openSearchPanel ? openFind : binding.run && keepReplacement(binding.run),
  shift: binding.shift && keepReplacement(binding.shift),
}));

/** The floating box covers the top of the scroller without taking part in its
 *  layout, so scrolling a match into view has to be told about it. */
const coveredByWidget = EditorView.coveredMargins.of((view) => {
  const elt = view.dom.querySelector(`.${WIDGET_CLASS}`);
  return elt ? { top: elt.getBoundingClientRect().bottom, elt } : null;
});

export function quollFindWidget(): Extension {
  return [
    search({ top: true, createPanel: (view) => new FindWidget(view) }),
    Prec.high(keymap.of([openReplaceBinding, ...findKeymap])),
    coveredByWidget,
  ];
}
