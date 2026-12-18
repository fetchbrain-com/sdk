import { defineConfig } from 'vitest/config';
import { version } from './package.json';

export default defineConfig({
  define: { __FB_SDK_VERSION__: JSON.stringify(version) },
  test: {
    globals: true,
    environment: 'node',
    include: ['src/**/*.test.ts', 'tests/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      reporter: ['text-summary', 'json-summary', 'html'],
      exclude: ['src/**/*.test.ts', 'src/**/*.d.ts', 'src/mock/**'],
      // Measured 2026-12-18: 96% lines / 89% branches. Keep the floor just below.
      thresholds: { lines: 95, statements: 95, functions: 95, branches: 88 },
    },
  },
});
