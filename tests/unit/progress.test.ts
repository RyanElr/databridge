import { describe, expect, it } from 'vitest';
import { ProgressTracker } from '@/server/operations/progress';

function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

describe('ProgressTracker', () => {
  it('ETA null pendant les 5 premières secondes, puis calculée sur le débit lissé', () => {
    const c = clock();
    const p = new ProgressTracker({ bytesTotal: 10_000, now: c.now });
    c.advance(1000);
    p.setBytesDone(1000);
    expect(p.snapshot().etaMs).toBeNull();
    expect(p.snapshot().phaseFraction).toBeCloseTo(0.1);
    c.advance(4000);
    p.setBytesDone(5000); // 1 octet/ms constant
    const s = p.snapshot();
    expect(s.elapsedMs).toBe(5000);
    expect(s.etaMs).toBe(5000);
  });

  it('jamais d’interpolation : sans nouvelle mesure, la progression ne bouge pas', () => {
    const c = clock();
    const p = new ProgressTracker({ bytesTotal: 1000, now: c.now });
    c.advance(6000);
    p.setBytesDone(300);
    const a = p.snapshot();
    c.advance(60_000);
    const b = p.snapshot();
    expect(b.bytesDone).toBe(a.bytesDone);
    expect(b.phaseFraction).toBe(a.phaseFraction);
    expect(b.etaMs).toBe(a.etaMs);
  });

  it('ETA null sans total connu ou sans débit', () => {
    const c = clock();
    const p = new ProgressTracker({ now: c.now });
    c.advance(10_000);
    p.setBytesDone(500);
    expect(p.snapshot().etaMs).toBeNull();
    expect(p.snapshot().phaseFraction).toBeNull();
    const q = new ProgressTracker({ bytesTotal: 100, now: c.now });
    c.advance(10_000);
    expect(q.snapshot().etaMs).toBeNull();
  });

  it('rien ne reste à transférer (ou total dépassé) : ETA null, jamais 0 ms', () => {
    const c = clock();
    const p = new ProgressTracker({ bytesTotal: 1000, now: c.now });
    c.advance(6000);
    p.setBytesDone(600);
    expect(p.snapshot().etaMs).toBeGreaterThan(0);
    c.advance(1000);
    p.setBytesDone(1000);
    expect(p.snapshot().etaMs).toBeNull();
    c.advance(1000);
    p.setBytesDone(1010); // mesure de la destination un peu au-dessus du total
    expect(p.snapshot().etaMs).toBeNull();
  });

  it('EWMA α = 0,3', () => {
    const c = clock();
    const p = new ProgressTracker({ bytesTotal: 1_000_000, now: c.now });
    c.advance(1000);
    p.setBytesDone(1000); // 1 o/ms
    c.advance(1000);
    p.setBytesDone(4000); // 3 o/ms -> 0,3*3 + 0,7*1 = 1,6 o/ms
    expect(p.bytesPerSecond()).toBeCloseTo(1600);
  });

  it('agrège les collections et ne régresse jamais', () => {
    const c = clock();
    const p = new ProgressTracker({
      now: c.now,
      collections: [
        { ns: 'app.a', docsTotal: 10 },
        { ns: 'app.b', docsTotal: 30 },
      ],
    });
    p.updateCollection('app.a', { docsDone: 10, status: 'done' });
    p.updateCollection('app.b', { docsDone: 15, status: 'running' });
    p.updateCollection('app.b', { docsDone: 5 });
    p.setBytesDone(100);
    p.setBytesDone(50);
    const s = p.snapshot();
    expect(s.docsDone).toBe(25);
    expect(s.docsTotal).toBe(40);
    expect(s.phaseFraction).toBeCloseTo(25 / 40);
    expect(s.bytesDone).toBe(100);
  });

  it('total connu sans aucune mesure : fraction null (barre indéterminée), jamais un 0 figé', () => {
    const c = clock();
    const p = new ProgressTracker({ bytesTotal: 407_400_000, collections: [{ ns: 'd.a', docsTotal: 100 }], now: c.now });
    c.advance(10_000);
    const s = p.snapshot();
    expect(s.phaseFraction).toBeNull();
    expect(s.bytesDone).toBe(0);
  });

  it('octets absents mais documents mesurés : fraction tirée des documents réels', () => {
    const c = clock();
    const p = new ProgressTracker({
      bytesTotal: 1_000,
      collections: [
        { ns: 'd.a', docsTotal: 100 },
        { ns: 'd.b', docsTotal: 100 },
      ],
      now: c.now,
    });
    p.updateCollection('d.a', { docsDone: 50 });
    expect(p.snapshot().phaseFraction).toBeCloseTo(0.25);
    // Dès qu'une mesure d'octets existe, elle prime.
    p.setCollectionBytes('d.a', 100);
    expect(p.snapshot().phaseFraction).toBeCloseTo(0.1);
  });

  it('octets par collection : plus grande des mesures réelles, somme sur les collections', () => {
    const p = new ProgressTracker({ bytesTotal: 1_000 });
    p.setCollectionBytes('d.a', 200); // ligne `d.a  200B` de mongorestore
    p.setCollectionBytes('d.a', 150); // sondage de la destination, plus ancien : ignoré
    p.setCollectionBytes('d.b', 300);
    p.setCollectionBytes('d.b', 320);
    expect(p.snapshot().bytesDone).toBe(520);
    expect(p.snapshot().phaseFraction).toBeCloseTo(0.52);
  });

  it('collection annoncée terminée par l’outil : sa taille mesurée est comptée, pas avant', () => {
    const p = new ProgressTracker({
      bytesTotal: 1_000,
      collections: [
        { ns: 'd.a', docsTotal: 3, bytesTotal: 400 },
        { ns: 'd.b', docsTotal: 5, bytesTotal: 600 },
      ],
    });
    p.updateCollection('d.a', { status: 'running' });
    expect(p.snapshot().bytesDone).toBe(0);
    p.updateCollection('d.a', { docsDone: 3, status: 'done' });
    expect(p.snapshot().bytesDone).toBe(400);
    p.updateCollection('d.b', { status: 'failed' });
    expect(p.snapshot().bytesDone).toBe(400);
    expect(p.snapshot().phaseFraction).toBeCloseTo(0.4);
  });
});
