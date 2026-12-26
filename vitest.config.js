import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.js', 'test/smoke.js'],
    testTimeout: 30000,
    coverage: {
      include: ['server.js', '{src,public,worker,scripts}/**/*.js'],
      reporter: ['text', 'html'],
    },
    unstubGlobals: true,
    unstubEnvs: true,
    env: { CARDS_OFFLINE: '1' },
  },
});
