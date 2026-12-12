/**
 * Runs `run` with `Date.now` under test control, so a CodeMirror parse inside it stops
 * where the test says rather than where the machine's load says.
 *
 * Why this works: `ParseContext.work` (@codemirror/language 6.13.1) reads its 20 ms budget
 * only through `Date.now()` — `LanguageState.init` and `LanguageState.apply` both call
 * `work(20, …)`. So:
 *   - `{ kind: "frozen" }` returns a constant: no budget ever expires, and every parse runs
 *     to the stop CodeMirror asks for (`max(mapPos(treeLen), viewport.to)`). A frontier
 *     that maps forward unchanged then stays mapped-equal on every keystroke, exactly.
 *   - `{ kind: "fuel", calls }` returns a constant for `calls` calls, then +1000 per call,
 *     so the budget expires after a fixed amount of parse work: a deterministic stand-in
 *     for a descheduled process, which is what makes a published frontier REGRESS.
 *
 * ⚠️ `tr.state` is computed lazily. A clock only governs the parse if the caller reads
 * `tr.state` (or creates the state) INSIDE `run` — `withParseClock(c, () => s.update(x))`
 * alone measures nothing. The `Transaction` constructor itself consumes one `Date.now()`.
 *
 * ⚠️ Coupled to upstream: if CodeMirror stops reading `Date.now` for its parse budget, fuel
 * no longer regresses anything. That fails loudly rather than silently: the frontier oracle
 * (cm-frontier-mapped-oracle.test.ts) asserts a positive regression count, and admission
 * row 2b asserts a regression outright.
 */
export type ParseClock =
  | { readonly kind: "frozen" }
  | { readonly kind: "fuel"; readonly calls: number };

export const FROZEN: ParseClock = { kind: "frozen" };

export function withParseClock<T>(clock: ParseClock, run: () => T): T {
  const realNow = Date.now;
  const base = realNow.call(Date);
  let remaining = clock.kind === "fuel" ? clock.calls : Number.POSITIVE_INFINITY;
  let skew = 0;
  Date.now = () => {
    if (remaining > 0) {
      remaining--;
      return base + skew;
    }
    skew += 1000;
    return base + skew;
  };
  try {
    return run();
  } finally {
    Date.now = realNow;
  }
}
