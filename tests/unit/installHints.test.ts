import { describe, expect, it } from 'vitest';
import { installHints } from '@/server/process/installHints';

describe('installHints : libellés alignés sur l’écran Réglages', () => {
  it('désigne le champ « Dossier des outils MongoDB », jamais un libellé anglais', () => {
    for (const platform of ['darwin', 'win32', 'linux'] as const) {
      const hint = installHints(platform);
      const text = [hint.title, ...hint.steps].join(' ');
      expect(text).not.toMatch(/Settings|Tools folder|Install the|Run:|Check:/);
      if (/Réglages/.test(text)) expect(text).toMatch(/Réglages > Dossier des outils MongoDB/);
    }
    expect(installHints('darwin').steps.join(' ')).toMatch(/Réglages > Dossier des outils MongoDB/);
    // Les commandes shell restent telles quelles.
    expect(installHints('darwin').commands).toEqual(['brew tap mongodb/brew', 'brew install mongodb-database-tools']);
  });
});
