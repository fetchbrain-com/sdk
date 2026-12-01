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
      reporter: ['text', 'json', 'html'],
      exclude: ['node_modules', 'dist', 'src/mock/**'],
    },
  },
});
