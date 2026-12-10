import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['src/**/*.test.ts'],
    // Outbound HTTP is stubbed before the module graph loads; see the file.
    setupFiles: ['./src/__tests__/support/fetch-stub.setup.ts'],
  },
});
