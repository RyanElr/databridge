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
    // macOS : l'archive officielle d'abord (aucun Xcode requis), Homebrew seulement en alternative.
    expect(installHints('darwin').commands).toEqual([]);
    expect(installHints('darwin').steps[0]).toMatch(/archive macOS/);
    expect(installHints('darwin').steps.join(' ')).toMatch(/Homebrew peut exiger une version récente de Xcode/);
  });
});
