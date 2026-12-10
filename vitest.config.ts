import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  test: {
    environment: 'node',
    // tests/tools : vrais mongodump/mongorestore, « SKIPPED (outils absents) » s'ils manquent.
    include: ['tests/unit/**/*.test.ts', 'tests/tools/**/*.test.ts'],
    // Isole chaque fichier de test dans un DATABRIDGE_DATA_DIR temporaire :
    // le vrai dossier de données de l'utilisateur n'est jamais touché.
    setupFiles: ['tests/setup/isolateDataDir.ts'],
    restoreMocks: true,
  },
});
