import { describe, expect, it } from 'vitest';
import {
  countLabel,
  formatBytes,
  formatDuration,
  formatEta,
  formatNumber,
  formatPercent,
  formatRelative,
  plural,
} from '@/lib/client/format';
import { backupStatusLabel, collectionTypeLabel, STATUS_LABELS, toolStatusLabel } from '@/lib/client/operationModel';

/** Espaces de la typographie française (Intl fr-FR : espace fine insécable pour les milliers). */
const norm = (s: string) => s.replace(/[  ]/g, ' ');

describe('ui : formats français', () => {
  it('nombres : séparateur de milliers et virgule décimale', () => {
    expect(norm(formatNumber(1234567))).toBe('1 234 567');
    expect(norm(formatNumber(1.5))).toBe('1,5');
    expect(formatNumber(null)).toBe('—');
  });

  it('tailles en octets : o, ko, Mo, Go, espace insécable avant l’unité', () => {
    expect(formatBytes(0)).toBe('0 o');
    expect(formatBytes(512)).toBe('512 o');
    expect(formatBytes(1536)).toBe('1,5 ko');
    expect(formatBytes(5 * 1024 * 1024)).toBe('5 Mo');
    expect(formatBytes(2.25 * 1024 ** 3)).toBe('2,3 Go');
    expect(formatBytes(-1)).toBe('—');
  });

  it('durées : « 20 s », « 3 min 12 s », « 2 h 07 min »', () => {
    expect(norm(formatDuration(850))).toBe('850 ms');
    expect(norm(formatDuration(20_000))).toBe('20 s');
    expect(norm(formatDuration(192_000))).toBe('3 min 12 s');
    expect(norm(formatDuration(2 * 3600_000 + 7 * 60_000))).toBe('2 h 07 min');
  });

  it('temps restant et pourcentage', () => {
    expect(formatEta(null)).toBe('calcul en cours…');
    expect(norm(formatEta(65_000))).toBe('environ 1 min 05 s');
    expect(norm(formatPercent(0.42))).toBe('42 %');
  });

  it('dates relatives en français', () => {
    const now = Date.parse('2026-06-01T12:00:00Z');
    expect(formatRelative(now - 10_000, now)).toBe('à l’instant');
    expect(formatRelative(now - 3 * 60_000, now)).toBe('il y a 3 minutes');
    expect(formatRelative(now - 86_400_000, now)).toBe('hier');
  });

  it('pluriels : 0 et 1 au singulier, au-delà au pluriel', () => {
    expect(plural(0, 'collection')).toBe('collection');
    expect(plural(1, 'collection')).toBe('collection');
    expect(plural(2, 'collection')).toBe('collections');
    expect(plural(3, 'contrôle échoué', 'contrôles échoués')).toBe('contrôles échoués');
    expect(norm(countLabel(1500, 'document'))).toBe('1 500 documents');
  });
});

describe('ui : libellés affichés à partir des codes du serveur', () => {
  it('statuts, états et types traduits, code inconnu affiché tel quel', () => {
    expect(STATUS_LABELS.succeeded).toBe('Réussie');
    expect(STATUS_LABELS.cancelling).toBe('Annulation en cours');
    expect(backupStatusLabel('ok')).toBe('Intacte');
    expect(backupStatusLabel('autre')).toBe('autre');
    expect(toolStatusLabel('missing')).toBe('Introuvable');
    expect(collectionTypeLabel('view')).toBe('vue');
    expect(collectionTypeLabel('timeseries')).toBe('série temporelle');
  });
});
