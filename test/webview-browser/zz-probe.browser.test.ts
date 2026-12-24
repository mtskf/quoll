// TEMPORARY: measures native vs Quoll selection paint on the CI platform.
import type { EditorSelection } from "@codemirror/state";
import { expect, it } from "vitest";
import { page } from "vitest/browser";
import { PROTOCOL_VERSION } from "../../src/shared/protocol.js";
import { settled } from "./helpers/frames.js";
import { productionPasteFixture } from "./helpers/production-paste-fixture.js";

it("probe", async () => {
  const report: string[] = [navigator.userAgent];
  for (const [theme, bg, fg] of [
    ["light", "#ffffff", "#1f1f1f"],
    ["dark", "#1f1f1f", "#cccccc"],
  ] as const) {
    await page.viewport(820, 720);
    const doc = "HHHHHHHH\n\nHHHHHHHH\n\nend\n";
    const f = await productionPasteFixture(doc);
    const style = f.win.document.createElement("style");
    style.textContent = `body{--vscode-editor-background:${bg};--vscode-editor-foreground:${fg};--vscode-foreground:${fg};background:${bg}}
      #hl{color:HighlightText;background-color:Highlight}`;
    f.win.document.head.append(style);
    f.send({ protocol: PROTOCOL_VERSION, type: "theme", themeKind: theme });
    await settled();
    f.view.focus();
    const Selection = f.view.state.selection.constructor as typeof EditorSelection;
    f.view.dispatch({
      selection: Selection.create([Selection.range(0, 8), Selection.range(10, 18)], 0),
    });
    await settled();
    const hl = f.win.document.createElement("div");
    hl.id = "hl";
    f.win.document.body.append(hl);
    const css = f.win.getComputedStyle(hl);
    report.push(`${theme} Highlight=${css.backgroundColor} HighlightText=${css.color}`);
    hl.remove();
    const base64 = await page.screenshot({ element: f.frame, base64: true, save: false });
    const image = new Image();
    image.src = `data:image/png;base64,${base64}`;
    await image.decode();
    const context = new OffscreenCanvas(image.width, image.height).getContext("2d");
    if (!context) {
      throw new Error("no context");
    }
    context.drawImage(image, 0, 0);
    for (const [who, pos] of [
      ["native", 0],
      ["quoll", 10],
    ] as const) {
      const at = f.view.coordsAtPos(pos);
      const end = f.view.coordsAtPos(pos + 8, -1);
      if (!at || !end) {
        throw new Error("no coords");
      }
      const x = Math.round(at.left);
      const top = Math.round(at.top) - 8;
      const width = Math.round(end.left) - x;
      const height = Math.round(at.bottom - at.top) + 16;
      const { data } = context.getImageData(x, top, width, height);
      const counts = new Map<string, number>();
      const rows: string[] = [];
      for (let y = 0; y < height; y++) {
        rows.push([...data.slice((y * width + 1) * 4, (y * width + 1) * 4 + 3)].join(","));
        for (let i = 0; i < width; i++) {
          const key = [...data.slice((y * width + i) * 4, (y * width + i) * 4 + 3)].join(",");
          counts.set(key, (counts.get(key) ?? 0) + 1);
        }
      }
      const common = [...counts].sort((a, b) => b[1] - a[1]).slice(0, 5);
      const first = rows.findIndex((row) => row !== rows[0]);
      const last = rows.length - 1 - [...rows].reverse().findIndex((row) => row !== rows[0]);
      report.push(
        `${theme} ${who} top=${at.top} glyphs=${at.bottom - at.top} rows=${first}..${last}/${height} ` +
          common.map(([key, n]) => `${key}x${n}`).join(" ")
      );
    }
    f.dispose();
  }
  expect.fail(`PROBE\n${report.join("\n")}`);
});
