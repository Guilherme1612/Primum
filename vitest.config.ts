import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['packages/*/test/**/*.test.ts', 'packages/server/src/modules/**/*.test.ts'],
    globalSetup: ['packages/server/test/global-setup.ts'],
    allowOnly: false,
    testTimeout: 60_000,
    hookTimeout: 300_000,
  },
});
