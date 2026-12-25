// @vitest-environment happy-dom
import { Compartment } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { lintMarkdown } from "../../../src/webview/cm/lint/engine.js";
import {
  lintField,
  proseLintEnabled,
  quollLint,
  setLintDiagnostics,
} from "../../../src/webview/cm/lint/extension.js";
import { RULES } from "../../../src/webview/cm/lint/rules/index.js";

// Each clock read moves the fake clock on by 1 ms, so a slice covers only a few
// steps. The repeated lines make the document several steps long (UNITS_PER_STEP).
describe("the editor runs the lint in slices", () => {
  const PART = "# A\n\n### This is very good\n\ntext \n\n\n\n- item \n";
  const DOC = PART.repeat(40);
  const prose = new Compartment();
  let view: EditorView;
  let published: number;

  beforeEach(() => {
    vi.useFakeTimers();
    let clock = 0;
    vi.spyOn(performance, "now").mockImplementation(() => ++clock);
    published = 0;
    view = new EditorView({
      parent: document.body,
      extensions: [
        quollLint(),
        prose.of(proseLintEnabled.of(false)),
        EditorView.updateListener.of((update) => {
          for (const tr of update.transactions) {
            published += tr.effects.filter((e) => e.is(setLintDiagnostics)).length;
          }
        }),
      ],
    });
  });

  afterEach(() => {
    view.destroy();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  const found = () => view.state.field(lintField);
  const setDoc = (insert: string) =>
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert } });
  /** Start a run for the current document and leave it unfinished. */
  const startRun = () => {
    vi.advanceTimersByTime(250);
    for (let i = 0; i < 5; i++) {
      vi.advanceTimersToNextTimer();
    }
    expect(published).toBe(0);
    expect(vi.getTimerCount()).toBe(1);
  };

  it("publishes once, at the end, what the full lint finds", () => {
    setDoc(DOC);
    startRun();
    vi.runAllTimers();
    expect(published).toBe(1);
    expect(found()).toEqual(lintMarkdown(DOC));
    expect(found().length).toBeGreaterThan(0);
  });

  it("drops the run when the document changes, and lints the new text", () => {
    setDoc(DOC);
    startRun();
    const next = DOC.replace("# A", "# A \n\n#### B");
    setDoc(next);
    vi.advanceTimersByTime(249);
    expect(published).toBe(0);
    vi.runAllTimers();
    expect(published).toBe(1);
    expect(found()).toEqual(lintMarkdown(next));
  });

  // Every point of a run is a place where typing can resume, including the gap
  // between the last slice and the publish.
  it("never publishes a result for an older document, wherever the edit lands", () => {
    const text = PART.repeat(8); // short, as every point of its run is tried
    const next = `# Other \n${text}`;
    for (let stopAfter = 0; ; stopAfter++) {
      setDoc(text);
      published = 0;
      vi.advanceTimersByTime(250);
      for (let i = 0; i < stopAfter; i++) {
        vi.advanceTimersToNextTimer();
      }
      if (published > 0) {
        expect(stopAfter).toBeGreaterThan(5); // the run was over: every earlier point is covered
        break;
      }
      setDoc(next);
      vi.runAllTimers();
      expect(published).toBe(1);
      expect(found()).toEqual(lintMarkdown(next));
    }
  });

  it("stops when the view is destroyed", () => {
    setDoc(DOC);
    startRun();
    view.destroy();
    expect(vi.getTimerCount()).toBe(0);
    expect(published).toBe(0);
  });

  it("follows a prose toggle that lands in the middle of a run", () => {
    const text = `${DOC}\nThis is very good.\n`;
    setDoc(text);
    startRun();
    view.dispatch({ effects: prose.reconfigure(proseLintEnabled.of(true)) });
    vi.runAllTimers();
    expect(published).toBe(1);
    expect(found()).toEqual(lintMarkdown(text, { prose: true }));
    expect(found().map((d) => d.code)).toContain("filler-words");
  });

  it("publishes no findings when the run itself throws part-way", () => {
    setDoc(DOC);
    vi.runAllTimers();
    expect(found().length).toBeGreaterThan(0);
    published = 0;
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    // Not a rule failure (those are isolated per rule): break the rule list itself,
    // which the run reaches after the parse.
    vi.spyOn(RULES, Symbol.iterator).mockImplementation(() => {
      throw new Error("engine");
    });
    setDoc(`${DOC}more`);
    vi.advanceTimersByTime(250);
    expect(spy).not.toHaveBeenCalled(); // the first slice got through
    vi.runAllTimers();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(published).toBe(1);
    expect(found()).toEqual([]);
  });
});
