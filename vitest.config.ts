import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    // Many tests start real programs, which is slow when they all do so at once.
    maxWorkers: '50%',
    testTimeout: 30_000,
  },
});
