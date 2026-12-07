import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    projects: [
      { test: { name: 'unit', include: ['packages/core/test/unit/**/*.test.ts'] } },
      {
        test: {
          name: 'e2e',
          include: ['packages/core/test/e2e/**/*.test.ts'],
          testTimeout: 180_000,
          hookTimeout: 120_000,
          fileParallelism: false,
          // One browser and one database at a time.
          pool: 'forks',
          maxWorkers: 1,
        },
      },
    ],
  },
});
