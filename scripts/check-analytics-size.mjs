#!/usr/bin/env node
// Bundle-size gate for the lazily loaded analytics code (spec §7b: ≤15 KB gzipped).
//
// Run after `npm run build` (`npm run size:analytics` does both). It reads the ESM
// build, finds the chunk(s) that dist/index.mjs loads with a dynamic `import()`,
// adds the chunks those statically import, gzips each with node:zlib (default
// level, as a CDN or registry would) and fails when the total is over the budget.
// It also fails when the main entry statically imports an analytics chunk (the
// code would then load with analytics off) or when no dynamic chunk is found
// (splitting was turned off and the analytics code is inlined again).
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, normalize, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const BUDGET_BYTES = 15_360;
const dist = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist');
const entry = join(dist, 'index.mjs');

function fail(msg) {
  console.error(`size:analytics FAIL: ${msg}`);
  process.exit(1);
}

if (!existsSync(entry)) fail('dist/index.mjs not found; run `npm run build` first');

const STATIC_RE = /(?:^|\n)\s*(?:import|export)\s*(?:[^'"]*?\bfrom\s*)?['"](\.{1,2}\/[^'"]+)['"]/g;
const DYNAMIC_RE = /\bimport\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g;

const specifiers = (file, re) =>
  [...readFileSync(file, 'utf8').matchAll(re)].map((m) => normalize(join(dirname(file), m[1])));

/** A file plus every relative chunk it statically imports, transitively. */
function staticClosure(file, seen = new Set()) {
  if (seen.has(file)) return seen;
  seen.add(file);
  for (const dep of specifiers(file, STATIC_RE)) staticClosure(dep, seen);
  return seen;
}

const mainGraph = staticClosure(entry);
const lazyRoots = [...mainGraph].flatMap((f) => specifiers(f, DYNAMIC_RE));
if (lazyRoots.length === 0) {
  fail('dist/index.mjs has no dynamic import() chunk; is ESM splitting on in tsup.config.ts?');
}

const lazy = new Set();
for (const root of lazyRoots) {
  if (mainGraph.has(root)) fail(`${relative(dist, root)} is statically imported by dist/index.mjs`);
  for (const f of staticClosure(root)) if (!mainGraph.has(f)) lazy.add(f);
}

let total = 0;
for (const f of [...lazy].sort()) {
  const raw = readFileSync(f);
  const gz = gzipSync(raw).length;
  total += gz;
  console.log(`  ${relative(dist, f).padEnd(32)} ${String(raw.length).padStart(7)} B raw  ${String(gz).padStart(6)} B gzip`);
}
const main = gzipSync(readFileSync(entry)).length;
console.log(`  ${'index.mjs (main, for reference)'.padEnd(32)} ${' '.repeat(16)}${String(main).padStart(6)} B gzip`);
console.log(`Analytics chunk(s): ${total} B gzipped (budget ${BUDGET_BYTES} B)`);
if (total > BUDGET_BYTES) fail(`analytics chunk(s) are ${total} B gzipped, over the ${BUDGET_BYTES} B budget`);
console.log('size:analytics PASS');
