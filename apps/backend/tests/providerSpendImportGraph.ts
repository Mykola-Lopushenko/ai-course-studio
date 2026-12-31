import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";

/**
 * A4-R3-4C.2.4. Test-only static import-graph scanner. It follows RELATIVE, RUNTIME (non type-only) static imports and
 * re-exports from an entry file and reports whether a target module is reachable, with the import chain. Dynamic `import()`
 * calls are deliberately NOT followed: they run later, after the caller has had the chance to prepare the environment.
 * Conservative: `import { type A, b }` counts as runtime, because `b` is a value.
 */
const STATIC_IMPORT = /^[ \t]*(?:import|export)\s+(?!type\b)(?:[^;'"`]*?\sfrom\s+)?["']([^"']+)["']/gm;

export function staticSpecifiers(source: string): string[] {
  const noComments = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^[ \t]*\/\/.*$/gm, "");
  const out: string[] = [];
  for (const m of noComments.matchAll(STATIC_IMPORT)) out.push(m[1]!);
  return out;
}

function resolveRelative(from: string, spec: string): string | null {
  if (!spec.startsWith(".")) return null; // packages are not part of this repository's graph
  const base = resolve(dirname(from), spec);
  for (const c of [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`]) if (existsSync(c) && statSync(c).isFile()) return c;
  return null;
}

/** Returns every import chain (entry ... importer) that statically reaches a file for which `isTarget(file)` is true. */
export function findStaticChainsTo(entry: string, isTarget: (file: string) => boolean): string[][] {
  const start = resolve(entry);
  const parent = new Map<string, string | null>([[start, null]]);
  const queue = [start];
  const hits: string[] = [];
  while (queue.length) {
    const file = queue.shift()!;
    for (const spec of staticSpecifiers(readFileSync(file, "utf8"))) {
      const r = resolveRelative(file, spec);
      if (!r) continue;
      if (isTarget(r)) {
        if (!hits.includes(file)) hits.push(file);
        continue;
      }
      if (!parent.has(r)) {
        parent.set(r, file);
        queue.push(r);
      }
    }
  }
  return hits.map((h) => {
    const chain: string[] = [];
    for (let f: string | null | undefined = h; f; f = parent.get(f)) chain.unshift(f);
    return chain;
  });
}

/**
 * A4-R3-4C.3. Every file reachable from `entry` through RELATIVE runtime static imports/re-exports (the entry included), plus the
 * set of non-relative (package or node:) specifiers used anywhere in that closure.
 */
export function staticClosure(entry: string): { files: string[]; externals: string[] } {
  const start = resolve(entry);
  const seen = new Set<string>([start]);
  const externals = new Set<string>();
  const queue = [start];
  while (queue.length) {
    const file = queue.shift()!;
    for (const spec of staticSpecifiers(readFileSync(file, "utf8"))) {
      const r = resolveRelative(file, spec);
      if (!spec.startsWith(".")) externals.add(spec);
      else if (r && !seen.has(r)) {
        seen.add(r);
        queue.push(r);
      }
    }
  }
  return { files: [...seen], externals: [...externals].sort() };
}
