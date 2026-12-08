// The columns a quote mark leaves visible on a quoted code row when its hidden
// bytes cannot express them: the leftover of a padding tab (CommonMark takes
// one of its columns as quote padding), or a list's padding that a hidden tab
// would otherwise swallow. A tab is one indivisible byte, so blockquote-reveal
// replaces it and draws the columns that remain as plain spaces, in the row's
// own font, lining up with the code's literal indentation. Display-only.

import type { EditorView } from "@codemirror/view";
import { QuollWidget } from "../widget-base.js";

export class QuotePaddingWidget extends QuollWidget {
  readonly widgetName = "QuotePaddingWidget";

  constructor(readonly cols: number) {
    super();
  }

  protected sameAs(other: QuollWidget): boolean {
    return other instanceof QuotePaddingWidget && other.cols === this.cols;
  }

  protected render(_view: EditorView, _signal: AbortSignal): HTMLElement {
    const el = document.createElement("span");
    el.className = "quoll-quote-padding";
    el.textContent = " ".repeat(this.cols);
    return el;
  }

  ignoreEvent(): boolean {
    return false;
  }
}
