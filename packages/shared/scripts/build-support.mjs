// Small build-support script for the dual CJS/ESM build, invoked with a
// mode argument from package.json's "build" script. Two responsibilities:
//
//   clean     - removes dist/ entirely before either tsc pass runs, so a
//               file renamed or deleted from src/ can never leave a stale
//               .js/.d.ts behind in dist/ or dist/esm/ from a previous
//               build (tsc's own incremental output does not delete files
//               that no longer have a source counterpart).
//   mark-esm  - writes dist/esm/package.json with {"type":"module"} after
//               the ESM tsc pass, so Node/bundler resolution treats the
//               plain .js files just emitted there as ES modules (real
//               `export`/`import` syntax) rather than CommonJS, without
//               renaming every emitted file to .mjs.
//
// Run as: node ./scripts/build-support.mjs clean|mark-esm
import { writeFileSync, mkdirSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const packageRoot = join(here, "..");
const distDir = join(packageRoot, "dist");
const esmDir = join(distDir, "esm");

const mode = process.argv[2];

if (mode === "clean") {
  rmSync(distDir, { recursive: true, force: true });
} else if (mode === "mark-esm") {
  mkdirSync(esmDir, { recursive: true });
  writeFileSync(join(esmDir, "package.json"), JSON.stringify({ type: "module" }, null, 2) + "\n");
} else {
  console.error(`Unknown build-support mode: ${JSON.stringify(mode)}. Expected "clean" or "mark-esm".`);
  process.exit(1);
}
