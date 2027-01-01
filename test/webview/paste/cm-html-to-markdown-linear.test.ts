// @vitest-environment happy-dom
// Growth of the rich-paste conversion, judged by counted work instead of time: a
// wall-clock ratio went red under load however it was sampled.
//
// Its own file because precise coverage is state of the whole V8 isolate: the counters
// are on from before the converter loads, and reading them resets them. The session is
// never disconnected: that would turn block counts off for `vitest --coverage` as well.
// It ends with the file's worker.
// Work inside a built-in, such as flattening a string, is not counted; regexes have the
// second test.
import { Session } from "node:inspector";
import { beforeAll, describe, expect, it } from "vitest";
import { HEAVY_FIXTURE_TIMEOUT_MS } from "../../shared/heavy-fixture-timeout.js";

const BREAK = "\\\n";

// A long <br> run fenced by text: the shape on which an `^edge*? core edge*$` regex
// backtracked in O(n²), and on which a per-unit search for the nearest text would too.
const htmlWithBreaks = (k: number): string => `<p><strong>x${"<br>".repeat(k)}x</strong>y</p>`;
const markdownWithBreaks = (k: number): string => `**x${BREAK.repeat(k)}x**y`;

describe("htmlToMarkdown — work on a long <br> run fenced by text on both sides", () => {
  const session = new Session();
  let convert: (html: string) => string | undefined;

  beforeAll(async () => {
    session.connect();
    session.post("Profiler.enable");
    session.post("Profiler.startPreciseCoverage", { callCount: true, detailed: true });
    // Loaded only now: V8 counts blocks only in code compiled after the start.
    const { htmlToMarkdown } = await import("../../../src/webview/cm/paste/html-to-markdown.js");
    convert = (html) => htmlToMarkdown(html)?.markdown;
  }, HEAVY_FIXTURE_TIMEOUT_MS);

  /** Block executions in `src/` since the last call (taking the counts resets them). */
  function takeBlockCount(): Promise<number> {
    return new Promise((resolve, reject) => {
      session.post("Profiler.takePreciseCoverage", (err, taken) => {
        if (err) {
          reject(err); // a throw in here would only be a warning
          return;
        }
        const ranges = taken.result
          .filter((script) => script.url.includes("/src/"))
          .flatMap((script) => script.functions.flatMap((fn) => fn.ranges));
        resolve(ranges.reduce((total, range) => total + range.count, 0));
      });
    });
  }

  async function blocksRun(k: number): Promise<number> {
    const html = htmlWithBreaks(k);
    await takeBlockCount();
    const markdown = convert(html);
    const blocks = await takeBlockCount();
    expect(markdown === markdownWithBreaks(k)).toBe(true); // not toBe(text): a huge diff
    // The counters are live: every <br> is visited at least once.
    expect(blocks).toBeGreaterThan(k);
    return blocks;
  }

  it(
    "runs a number of code blocks that grows linearly with the run",
    async () => {
      const small = await blocksRun(500);
      const large = await blocksRun(2_000);
      // 4x the input: linear work is at most 4x, a rescan per break is close to 16x.
      expect(large / small).toBeLessThan(5);
      // Leave counts behind for `vitest --coverage`, which reads the same counters.
      convert(htmlWithBreaks(1));
    },
    HEAVY_FIXTURE_TIMEOUT_MS
  );

  // Backtracking happens inside the regex engine, where no block is counted.
  it(
    "hands the whole run to no regex but the line-by-line marker escapes",
    () => {
      const html = htmlWithBreaks(500);
      const run = BREAK.repeat(100);
      const given = new Set<string>();
      // Every regex operation, String's included, goes through a replaced `exec`.
      const exec = RegExp.prototype.exec;
      RegExp.prototype.exec = function (subject) {
        if (String(subject).includes(run)) {
          given.add(String(this));
        }
        return exec.call(this, subject);
      };
      try {
        convert(html);
      } finally {
        RegExp.prototype.exec = exec;
      }
      // `escapeMarkers`: neither can match across a line end, so neither rescans the run.
      // Before adding a regex here, check that it cannot backtrack over the run.
      expect([...given]).toEqual([
        String.raw`/^([^\S\n\r\u2028\u2029]*)([#>+-])/gm`,
        String.raw`/^([^\S\n\r\u2028\u2029]*)(\d{1,9})([.)])(\s|$)/gm`,
      ]);
    },
    HEAVY_FIXTURE_TIMEOUT_MS
  );
});
