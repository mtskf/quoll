// Fixture: a forwarded name needs its own consumer. Nothing imports `upstream`
// from this barrel (the consumer imports the declaring module directly), so the
// forwarded name is dead even though the upstream declaration is used.
// Exported for tests.
export { upstream, upstream as forwardedTestOnly } from "./upstream.js";
