import type { SyntaxNodeRef, Tree } from "@lezer/common";

// A computation that can be paused. It `yield`s between small units of work; at
// each yield the caller may do something else and resume later, or drop it. The
// result is the generator's return value, and it does not depend on where the
// caller paused, so one implementation serves both the synchronous callers
// (`runSteps`) and the editor, which runs it in short slices so that a large
// document does not block typing (extension.ts).
export type Steps<T> = Generator<undefined, T, undefined>;

// How many tree nodes or lines make one step. Each takes well under a microsecond
// to a few, while a yield has to climb every `yield*` above it: one yield per node
// made a 1 MB lint several times slower. Heavier units (a table, a paragraph) are
// a step each.
export const UNITS_PER_STEP = 64;

/** Run a pausable computation to the end without pausing. */
export function runSteps<T>(steps: Steps<T>): T {
  let step = steps.next();
  while (!step.done) {
    step = steps.next();
  }
  return step.value;
}

/** `tree.iterate({ enter: visit })`, pausable: the same nodes in the same
 *  pre-order. As with `iterate`, returning `false` skips the node's children, and
 *  the node ref is only valid during the call. `visit` must be cheap:
 *  UNITS_PER_STEP calls make one step. */
export function* walkTree(
  tree: Tree,
  visit: (node: SyntaxNodeRef) => boolean | undefined
): Steps<void> {
  const cursor = tree.cursor();
  let descend = true;
  let visited = 0;
  do {
    if (++visited % UNITS_PER_STEP === 0) {
      yield;
    }
    descend = visit(cursor) !== false;
  } while (cursor.next(descend));
}
