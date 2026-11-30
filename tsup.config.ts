import { defineConfig, type Options } from 'tsup';
import { version } from './package.json';

const shared: Options = {
  entry: ['src/index.ts', 'src/mock/index.ts'],
  sourcemap: true,
  treeshake: true,
  minify: false,
  external: ['crawlee'],
  define: { __FB_SDK_VERSION__: JSON.stringify(version) },
};

// No `clean` here: the two configs build in parallel, so `npm run build` empties dist/ first.
export default defineConfig([
  // CommonJS: one file per entry (the analytics code is inlined behind its dynamic import).
  { ...shared, format: ['cjs'], dts: true, splitting: false },
  // ESM: code splitting, so the dynamic `import("./analytics/collector")` becomes its own
  // chunk that is loaded only when analytics is on (checked by scripts/check-analytics-size.mjs).
  { ...shared, format: ['esm'], splitting: true },
]);
