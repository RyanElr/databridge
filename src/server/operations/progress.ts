import type { CollectionProgress, CollectionProgressStatus, ProgressState } from '../types';

/**
 * Calcul de progression à partir de mesures RÉELLES uniquement (cf. ARCHITECTURE F) :
 * - aucune extrapolation dans le temps : sans nouvelle mesure, les valeurs ne bougent pas ;
 * - débit lissé par moyenne mobile exponentielle (EWMA, α = 0,3) ;
 * - ETA = octets restants / débit lissé, `null` pendant les 5 premières secondes,
 *   sans total connu, sans débit mesuré ou quand plus rien ne reste à transférer.
 */

export const EWMA_ALPHA = 0.3;
export const ETA_WARMUP_MS = 5_000;
/** Écart minimal entre deux mesures pour calculer un débit instantané fiable. */
export const MIN_SAMPLE_INTERVAL_MS = 200;

export interface ProgressTrackerOptions {
  bytesTotal?: number | null;
  docsTotal?: number | null;
  /**
   * `bytesTotal` d'une collection : taille BSON mesurée (contrôle à blanc, inspection de
   * l'archive). Sert uniquement quand l'outil annonce la collection terminée (`done`).
   */
  collections?: { ns: string; docsTotal: number | null; bytesTotal?: number | null }[];
  now?: () => number;
  alpha?: number;
  warmupMs?: number;
}

export class ProgressTracker {
  private readonly now: () => number;
  private readonly alpha: number;
  private readonly warmupMs: number;
  private readonly startedAt: number;
  private bytesTotal: number | null;
  private docsTotalOverride: number | null;
  private bytesDone = 0;
  /** Vrai dès qu'une mesure d'octets a été reçue (sinon la fraction n'est pas tirée des octets). */
  private bytesMeasured = false;
  /** Vrai dès qu'une mesure de documents a été reçue. */
  private docsMeasured = false;
  /** Octets mesurés par collection (max des sources : lignes de l'outil, sondage de la destination). */
  private readonly bytesByNs = new Map<string, number>();
  private readonly collectionBytesTotal = new Map<string, number>();
  private lastSample: { t: number; bytes: number } | null = null;
  private rate: number | null = null; // octets / ms
  private readonly collections = new Map<string, CollectionProgress>();

  constructor(opts: ProgressTrackerOptions = {}) {
    this.now = opts.now ?? Date.now;
    this.alpha = opts.alpha ?? EWMA_ALPHA;
    this.warmupMs = opts.warmupMs ?? ETA_WARMUP_MS;
    this.startedAt = this.now();
    this.bytesTotal = validTotal(opts.bytesTotal);
    this.docsTotalOverride = validTotal(opts.docsTotal);
    for (const c of opts.collections ?? []) {
      this.collections.set(c.ns, { ns: c.ns, docsDone: 0, docsTotal: validTotal(c.docsTotal), status: 'pending' });
      const bt = validTotal(c.bytesTotal);
      if (bt !== null) this.collectionBytesTotal.set(c.ns, bt);
    }
  }

  setBytesTotal(total: number | null): void {
    this.bytesTotal = validTotal(total);
  }

  setDocsTotal(total: number | null): void {
    this.docsTotalOverride = validTotal(total);
  }

  /** Enregistre une mesure d'octets traités (valeur cumulée, jamais décroissante). */
  setBytesDone(bytes: number): void {
    if (!Number.isFinite(bytes) || bytes < 0) return;
    const t = this.now();
    const value = Math.max(this.bytesDone, Math.floor(bytes));
    if (this.lastSample === null) {
      this.lastSample = { t: this.startedAt, bytes: 0 };
    }
    const dt = t - this.lastSample.t;
    if (dt >= MIN_SAMPLE_INTERVAL_MS) {
      const inst = (value - this.lastSample.bytes) / dt;
      this.rate = this.rate === null ? inst : this.alpha * inst + (1 - this.alpha) * this.rate;
      this.lastSample = { t, bytes: value };
    }
    this.bytesDone = value;
    this.bytesMeasured = true;
  }

  /**
   * Mesure d'octets d'UNE collection (cumulée, jamais décroissante) : le total traité est la
   * somme par collection. Plusieurs sources réelles peuvent alimenter la même collection
   * (lignes `ns  133MB` de mongorestore, taille mesurée dans la destination) : on garde la
   * plus grande, sans jamais additionner deux mesures du même volume.
   */
  setCollectionBytes(ns: string, bytes: number): void {
    if (!Number.isFinite(bytes) || bytes < 0) return;
    const prev = this.bytesByNs.get(ns) ?? 0;
    const next = Math.max(prev, Math.floor(bytes));
    this.bytesByNs.set(ns, next);
    if (next === prev && this.bytesMeasured) return;
    let sum = 0;
    for (const v of this.bytesByNs.values()) sum += v;
    this.setBytesDone(sum);
  }

  addBytes(delta: number): void {
    if (Number.isFinite(delta) && delta > 0) this.setBytesDone(this.bytesDone + delta);
  }

  /** Met à jour une collection (crée l'entrée si besoin). `docsDone` est cumulatif. */
  updateCollection(
    ns: string,
    update: { docsDone?: number; docsTotal?: number | null; status?: CollectionProgressStatus },
  ): void {
    const cur = this.collections.get(ns) ?? { ns, docsDone: 0, docsTotal: null, status: 'pending' as const };
    const next: CollectionProgress = { ...cur };
    if (update.docsDone !== undefined && Number.isFinite(update.docsDone) && update.docsDone >= 0) {
      next.docsDone = Math.max(cur.docsDone, Math.floor(update.docsDone));
      this.docsMeasured = true;
    }
    if (update.docsTotal !== undefined) next.docsTotal = validTotal(update.docsTotal);
    if (update.status !== undefined) next.status = update.status;
    this.collections.set(ns, next);
    // Collection annoncée terminée par l'outil : tout son volume (mesuré) est écrit.
    if (update.status === 'done' && cur.status !== 'done') {
      const total = this.collectionBytesTotal.get(ns);
      if (total !== undefined) this.setCollectionBytes(ns, total);
    }
  }

  /** Débit lissé en octets/seconde, `null` si non mesuré. */
  bytesPerSecond(): number | null {
    return this.rate === null ? null : this.rate * 1000;
  }

  snapshot(): ProgressState {
    const elapsedMs = Math.max(0, this.now() - this.startedAt);
    const collections = [...this.collections.values()].map((c) => ({ ...c }));
    const docsDone = collections.reduce((s, c) => s + c.docsDone, 0);
    let docsTotal: number | null = this.docsTotalOverride;
    if (docsTotal === null && collections.length > 0 && collections.every((c) => c.docsTotal !== null)) {
      docsTotal = collections.reduce((s, c) => s + (c.docsTotal ?? 0), 0);
    }

    // Fraction tirée d'une MESURE reçue uniquement : un total connu sans aucune mesure donne
    // `null` (barre indéterminée), jamais un 0 figé présenté comme une mesure.
    let phaseFraction: number | null = null;
    if (this.bytesMeasured && this.bytesTotal !== null && this.bytesTotal > 0) {
      phaseFraction = clamp01(this.bytesDone / this.bytesTotal);
    } else if (this.docsMeasured && docsTotal !== null && docsTotal > 0) {
      phaseFraction = clamp01(docsDone / docsTotal);
    }

    // Plus rien à transférer (ou total dépassé) : pas de temps restant, jamais « 0 ms ».
    let etaMs: number | null = null;
    if (elapsedMs >= this.warmupMs && this.bytesTotal !== null && this.rate !== null && this.rate > 0) {
      const remaining = this.bytesTotal - this.bytesDone;
      if (remaining > 0) etaMs = Math.max(1, Math.round(remaining / this.rate));
    }

    return {
      phaseFraction,
      docsDone,
      docsTotal,
      bytesDone: this.bytesDone,
      bytesTotal: this.bytesTotal,
      elapsedMs,
      etaMs,
      collections,
    };
  }
}

function validTotal(v: number | null | undefined): number | null {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : null;
}

function clamp01(x: number): number {
  return Math.min(1, Math.max(0, x));
}

/** Progression vide (aucune mesure). */
export function emptyProgress(elapsedMs = 0): ProgressState {
  return {
    phaseFraction: null,
    docsDone: 0,
    docsTotal: null,
    bytesDone: 0,
    bytesTotal: null,
    elapsedMs,
    etaMs: null,
    collections: [],
  };
}
