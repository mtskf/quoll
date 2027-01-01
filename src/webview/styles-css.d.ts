// esbuild extracts this stylesheet from its side-effect imports; tsc only needs
// to know that it exists. The pattern names the one stylesheet rather than
// `*.css`, so tsc still reports a side-effect import of a misspelt file name.
declare module "*/styles.css" {}
