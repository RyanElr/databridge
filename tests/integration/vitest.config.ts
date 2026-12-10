import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

/**
 * Tests d'intégration (instances MongoDB locales de mongodb-memory-server).
 * Lancement : `npx vitest run --config tests/integration/vitest.config.ts`
 * Mêmes alias et même isolement de DATABRIDGE_DATA_DIR que la configuration principale.
 */
export default defineConfig({
  root: fileURLToPath(new URL('../..', import.meta.url)),
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('../../src', import.meta.url)),
    },
  },
  test: {
    environment: 'node',
    include: ['tests/integration/**/*.test.ts'],
    setupFiles: ['tests/setup/isolateDataDir.ts'],
    restoreMocks: true,
    // Démarrage des replica sets : quelques secondes ; jamais en parallèle pour rester léger.
    testTimeout: 60_000,
    hookTimeout: 180_000,
    fileParallelism: false,
  },
});
