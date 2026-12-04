// Real-Chromium gate for a TITLED callout's marker row (REV-20261203-15). With the caret
// outside, the conceal hides only `> [!TYPE] ` (plus any fold suffix), so the title row
// stays on screen and must keep the panel's rounded top corners + top padding — the
// corner may not migrate to the body line as it does for an untitled callout. happy-dom
// has no layout and drops calc() radii, so the painted facts live here. Each case also
// moves the caret into the body and back out, since the corner rides a selection-driven
// rebuild.

import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it } from "vitest";
import { blockStyle } from "../../src/webview/cm/decorations/block-style.js";
import { calloutMarkerConcealField } from "../../src/webview/cm/decorations/callout-marker-conceal.js";
import { quollSyntaxReveal } from "../../src/webview/cm/decorations/index.js";
import { quollBlockStyleTheme, quollCmLinePaddingTheme } from "../../src/webview/cm/theme.js";
import { settled } from "./helpers/frames.js";

let view: EditorView | undefined;
afterEach(() => {
  view?.destroy();
  view = undefined;
  for (const n of document.body.querySelectorAll(".cm-callout-title-probe")) {
    n.remove();
  }
});

function mount(doc: string, caret: number): EditorView {
  const parent = document.createElement("div");
  parent.className = "cm-callout-title-probe";
  parent.style.width = "500px";
  document.body.appendChild(parent);
  return new EditorView({
    state: EditorState.create({
      doc,
      selection: EditorSelection.single(caret),
      extensions: [
        markdown({ base: markdownLanguage }),
        quollSyntaxReveal(),
        blockStyle,
        calloutMarkerConcealField,
        quollCmLinePaddingTheme,
        quollBlockStyleTheme,
      ],
    }),
    parent,
  });
}

const px = (s: string): number => Number.parseFloat(s || "0");

interface RowFacts {
  text: string;
  height: number;
  topLeftRadius: number;
  topRightRadius: number;
  paddingTop: number;
  bodyTopLeftRadius: number;
}

function rowFacts(v: EditorView): RowFacts {
  const rows = [...v.contentDOM.querySelectorAll<HTMLElement>(".cm-line")];
  const title = rows[0] as HTMLElement;
  const body = rows[1] as HTMLElement;
  const cs = getComputedStyle(title);
  return {
    text: title.textContent ?? "",
    height: title.getBoundingClientRect().height,
    topLeftRadius: px(cs.borderTopLeftRadius),
    topRightRadius: px(cs.borderTopRightRadius),
    paddingTop: px(cs.paddingTop),
    bodyTopLeftRadius: px(getComputedStyle(body).borderTopLeftRadius),
  };
}

const CASES: Array<[string, string, string]> = [
  ["plain title", "> [!WARNING] タイトル", "タイトル"],
  ["fold suffix +", "> [!WARNING]+ heads up", "heads up"],
  ["fold suffix -", "> [!WARNING]- heads up", "heads up"],
  ["bold title", "> [!TIP] **bold title**", "bold title"],
];

describe("callout title row — painted corners and padding (real Chromium)", () => {
  for (const [name, markerRow, title] of CASES) {
    it(`${name}: the title row shows, keeps the top corners and padding, through a caret in/out`, async () => {
      const doc = `${markerRow}\n> body\n\npara`;
      const outside = doc.indexOf("para") + 1;
      view = mount(doc, outside);
      await settled();
      const before = rowFacts(view);
      expect(before.text).toContain(title);
      expect(before.text).not.toContain("[!");
      expect(before.text).not.toContain("**");
      expect(before.height).toBeGreaterThan(0);
      expect(before.topLeftRadius).toBeGreaterThan(0);
      expect(before.topRightRadius).toBeGreaterThan(0);
      expect(before.paddingTop).toBeGreaterThan(0);
      expect(before.bodyTopLeftRadius).toBe(0);

      view.dispatch({ selection: { anchor: doc.indexOf("body") + 1 } });
      await settled();
      const inside = rowFacts(view);
      expect(inside.text).toContain("[!");
      expect(inside.topLeftRadius).toBe(before.topLeftRadius);
      expect(inside.paddingTop).toBe(before.paddingTop);

      view.dispatch({ selection: { anchor: outside } });
      await settled();
      expect(rowFacts(view)).toEqual(before);
    });
  }

  it("an indented titled callout: the title lines up with the body text", async () => {
    // Body rows keep the 0-3 spaces of indent before `>` (blockquote-reveal hides only
    // the `>`), so the title row must keep them too.
    const doc = "  > [!NOTE] Title\n  > body\n\npara";
    view = mount(doc, doc.indexOf("para") + 1);
    await settled();
    const left = (pos: number): number => (view as EditorView).coordsAtPos(pos)?.left ?? Number.NaN;
    expect(rowFacts(view).text).toContain("Title");
    expect(Math.abs(left(doc.indexOf("Title")) - left(doc.indexOf("body")))).toBeLessThanOrEqual(
      0.5
    );
  });

  it("contrast: an untitled callout still hides its marker row and the body takes the corner", async () => {
    const doc = "> [!WARNING]\n> body\n\npara";
    view = mount(doc, doc.indexOf("para") + 1);
    await settled();
    const facts = rowFacts(view);
    expect(facts.height).toBe(0);
    expect(facts.bodyTopLeftRadius).toBeGreaterThan(0);
  });
});
