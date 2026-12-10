import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll } from 'vitest';

/**
 * Chaque fichier de test reçoit son propre DATABRIDGE_DATA_DIR temporaire :
 * le vrai dossier de données de l'utilisateur n'est jamais lu ni écrit.
 */
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dbx-test-'));
process.env.DATABRIDGE_DATA_DIR = dir;
process.env.DATABRIDGE_PORT = '4999';

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});
