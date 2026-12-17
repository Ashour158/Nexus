import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    testTimeout: 15000,
    // Public-surface fixtures truncate WhatsAppMessage between tests. The
    // business webhook suite needs its receipt history intact to verify replay.
    fileParallelism: false,
  },
});
