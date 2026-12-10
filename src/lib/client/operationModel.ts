/**
 * Modèle d'affichage des opérations (logique pure, testable sans navigateur) :
 * libellés, étapes réelles par type d'opération, état de chaque étape, règles de nommage
 * des bases (miroir de `server/validation/names.ts`, messages en français).
 */
import type {
  CheckResult,
  CheckStatus,
  CollectionProgressStatus,
  CompareLevel,
  DestinationState,
  Operation,
  OperationStatus,
  OperationType,
  VerificationReport,
} from '@/server/types';

export const TERMINAL: readonly OperationStatus[] = ['cancelled', 'failed', 'succeeded', 'interrupted'];
export const isTerminal = (s: OperationStatus | null | undefined): boolean => !!s && TERMINAL.includes(s);
export const isActive = (s: OperationStatus | null | undefined): boolean => !!s && !TERMINAL.includes(s);

export const TYPE_LABELS: Record<OperationType, string> = {
  migration: 'Migration',
  backup: 'Sauvegarde',
  restore: 'Restauration',
  compare: 'Comparaison',
  import: 'Import',
};

export const STATUS_LABELS: Record<OperationStatus, string> = {
  queued: 'En attente',
  running: 'En cours',
  cancelling: 'Annulation en cours',
  cancelled: 'Annulée',
  failed: 'Échouée',
  succeeded: 'Réussie',
  interrupted: 'Interrompue',
};

export type Tone = 'success' | 'warning' | 'destructive' | 'default' | 'secondary' | 'outline';

export const STATUS_TONE: Record<OperationStatus, Tone> = {
  queued: 'secondary',
  running: 'default',
  cancelling: 'warning',
  cancelled: 'outline',
  failed: 'destructive',
  succeeded: 'success',
  interrupted: 'warning',
};

/** Étapes RÉELLES publiées par chaque service (noms identiques à ceux du serveur). */
export const MIGRATION_PHASES = ['preflight', 'fingerprint', 'dump', 'checksum', 'restore', 'verify'] as const;
export const BACKUP_PHASES = ['preparing', 'dumping', 'checksum', 'inspecting'] as const;
export const RESTORE_PHASES = ['preflight', 'checking-destination', 'restoring', 'verifying'] as const;
export const IMPORT_PHASES = ['uploading', 'inspecting'] as const;

export const PHASE_LABELS: Record<OperationType, Record<string, string>> = {
  migration: {
    preflight: 'Contrôles préalables',
    fingerprint: 'Empreinte de la source',
    dump: 'Sauvegarde de la source (mongodump)',
    checksum: 'Somme de contrôle de l’archive (SHA-256)',
    restore: 'Restauration dans la destination (mongorestore)',
    verify: 'Vérification',
  },
  backup: {
    preparing: 'Préparation',
    dumping: 'Export (mongodump)',
    checksum: 'Somme de contrôle (SHA-256)',
    inspecting: 'Inspection de l’archive',
  },
  restore: {
    preflight: 'Contrôles préalables',
    'checking-destination': 'Contrôle de la destination',
    restoring: 'Restauration (mongorestore)',
    verifying: 'Vérification',
  },
  compare: {
    metadata: 'Métadonnées et décomptes',
    hash: 'Empreinte serveur (dbHash)',
    deep: 'Comparaison document par document',
  },
  import: {
    uploading: 'Envoi',
    inspecting: 'Inspection de l’archive',
  },
};

export function phaseLabel(type: OperationType, phase: string): string {
  return PHASE_LABELS[type]?.[phase] ?? phase;
}

/** Étapes d'une comparaison selon son niveau (cf. `compare/engine.ts`). */
export function comparePhases(level: CompareLevel | null | undefined): string[] {
  if (level === 'hash') return ['metadata', 'hash', 'deep'];
  if (level === 'deep') return ['metadata', 'deep'];
  return ['metadata'];
}

/** Liste des étapes connues pour un type d'opération ; `params` sert au niveau de comparaison. */
export function phasesFor(type: OperationType, params?: Record<string, unknown> | null): string[] {
  switch (type) {
    case 'migration':
      return [...MIGRATION_PHASES];
    case 'backup':
      return [...BACKUP_PHASES];
    case 'restore':
      return [...RESTORE_PHASES];
    case 'import':
      return [...IMPORT_PHASES];
    case 'compare': {
      const level = params?.level;
      return comparePhases(level === 'quick' || level === 'hash' || level === 'deep' ? level : null);
    }
  }
}

export type StepState = 'done' | 'active' | 'failed' | 'cancelled' | 'pending' | 'skipped' | 'unknown';

export interface StepView {
  name: string;
  label: string;
  state: StepState;
}

/** Étapes d'attente enregistrées avant la première étape réelle d'un service. */
const PRE_START_PHASES = new Set(['queued', 'starting']);

/**
 * État de chaque étape, à partir de ce qui est RÉELLEMENT connu :
 * - l'étape courante vient de l'événement `phase` (direct) ou de `operation.phase`, qui garde
 *   la dernière étape atteinte, y compris après la fin (annulation, échec, interruption) :
 *   étapes précédentes faites, étape d'arrêt marquée, suivantes non exécutées ;
 * - arrêt avant la première étape (`queued` / `starting`) : aucune étape exécutée ;
 * - lignes anciennes où `phase` contient le statut final : étape inconnue (jamais devinée),
 *   sauf succès (toutes faites).
 */
export function stepStates(input: {
  type: OperationType;
  phases: string[];
  status: OperationStatus | null;
  /** Étape vue en direct (événement `phase`). */
  livePhase: { name: string; index: number; total: number } | null;
  /** `operation.phase` : dernière étape atteinte (lignes anciennes : statut final). */
  storedPhase: string | null;
}): StepView[] {
  const { type, status } = input;
  let phases = input.phases;
  // Le nombre d'étapes annoncé par le serveur prime (ex. niveau de comparaison).
  if (input.livePhase && input.livePhase.total > 0 && input.livePhase.total !== phases.length && type === 'compare') {
    phases = comparePhases(input.livePhase.total === 3 ? 'hash' : input.livePhase.total === 2 ? 'deep' : 'quick');
  }
  let current = -1;
  if (input.livePhase) current = phases.indexOf(input.livePhase.name);
  if (current === -1 && input.livePhase) current = Math.min(input.livePhase.index, phases.length - 1);
  if (current === -1 && input.storedPhase) current = phases.indexOf(input.storedPhase);
  const stoppedBeforeStart =
    current === -1 && isTerminal(status) && status !== 'succeeded' && !!input.storedPhase && PRE_START_PHASES.has(input.storedPhase);

  return phases.map((name, i) => {
    const label = phaseLabel(type, name);
    let state: StepState;
    if (status === 'succeeded') {
      state = current === -1 || i <= current ? 'done' : 'skipped';
    } else if (status === 'queued') {
      state = 'pending';
    } else if (stoppedBeforeStart) {
      state = 'skipped';
    } else if (current === -1) {
      state = isTerminal(status) ? 'unknown' : 'pending';
    } else if (i < current) {
      state = 'done';
    } else if (i > current) {
      state = isTerminal(status) ? 'skipped' : 'pending';
    } else if (status === 'failed' || status === 'interrupted') {
      state = 'failed';
    } else if (status === 'cancelled' || status === 'cancelling') {
      state = status === 'cancelled' ? 'cancelled' : 'active';
    } else {
      state = 'active';
    }
    return { name, label, state };
  });
}

/* ------------------------------------------------------------------ */
/* Collections                                                         */
/* ------------------------------------------------------------------ */

/**
 * Libellé d'une collection selon l'état FINAL de l'opération : à l'arrêt, les outils marquent
 * `failed` la collection en cours ; après une annulation (ou un arrêt de l'application), ce
 * n'est pas un échec de la collection : « annulée » / « interrompue », jamais en rouge.
 */
export function collectionStatusView(
  status: CollectionProgressStatus,
  opStatus: OperationStatus | null | undefined,
): { label: string; tone: Tone } {
  const stoppedBy =
    opStatus === 'cancelled' || opStatus === 'cancelling' ? 'annulée' : opStatus === 'interrupted' ? 'interrompue' : null;
  switch (status) {
    case 'done':
      return { label: 'terminée', tone: 'success' };
    case 'failed':
      return stoppedBy ? { label: stoppedBy, tone: 'warning' } : { label: 'échouée', tone: 'destructive' };
    case 'running':
      if (stoppedBy && opStatus !== 'cancelling') return { label: stoppedBy, tone: 'warning' };
      if (isTerminal(opStatus)) return { label: 'arrêtée', tone: 'warning' };
      return { label: 'en cours', tone: 'default' };
    case 'pending':
      return isTerminal(opStatus) && opStatus !== 'succeeded'
        ? { label: 'non effectuée', tone: 'outline' }
        : { label: 'en attente', tone: 'outline' };
  }
}

/* ------------------------------------------------------------------ */
/* Progression                                                         */
/* ------------------------------------------------------------------ */

/** Volume affiché : plafonné au total connu (la mesure brute de la destination peut le dépasser un peu). */
export function displayedBytes(bytesDone: number, bytesTotal: number | null | undefined): number {
  if (typeof bytesTotal === 'number' && Number.isFinite(bytesTotal) && bytesTotal > 0) return Math.min(bytesDone, bytesTotal);
  return bytesDone;
}

/** Temps restant affichable : `null` si inconnu ou nul (jamais « 0 ms »). */
export function displayedEtaMs(etaMs: number | null | undefined): number | null {
  return typeof etaMs === 'number' && Number.isFinite(etaMs) && etaMs > 0 ? etaMs : null;
}

/* ------------------------------------------------------------------ */
/* Contrôles                                                           */
/* ------------------------------------------------------------------ */

export const CHECK_ORDER: Record<CheckStatus, number> = { fail: 0, warn: 1, pass: 2, skipped: 3 };

export function countChecks(checks: CheckResult[]): Record<CheckStatus, number> {
  const out: Record<CheckStatus, number> = { pass: 0, warn: 0, fail: 0, skipped: 0 };
  for (const c of checks) out[c.status] = (out[c.status] ?? 0) + 1;
  return out;
}

/* ------------------------------------------------------------------ */
/* Source (rapport de vérification)                                    */
/* ------------------------------------------------------------------ */

export const SOURCE_TEXT: Record<VerificationReport['sourceUnchanged'], { title: string; text: string }> = {
  yes: { title: 'Source inchangée', text: 'Aucune écriture n’a atteint la base source pendant l’opération.' },
  changed: {
    title: 'Écritures détectées sur la source',
    text: 'La source a changé pendant la copie : la copie reflète la source au moment de la sauvegarde et peut ne pas contenir ces écritures ; la vérification a donc échoué. Pour une copie cohérente, relancer la migration pendant une fenêtre de maintenance, après avoir arrêté les applications qui écrivent dans la source.',
  },
  unknown: {
    title: 'Les modifications de la source n’ont pas pu être vérifiées',
    text: 'La source a seulement été lue, mais des écritures simultanées d’autres clients ne peuvent pas être exclues.',
  },
};

/**
 * Texte de l'état de la source : le détail RÉEL du contrôle `source.unchanged` (surveillance
 * indisponible, interrompue, non démarrée…) plutôt qu'une cause supposée.
 */
export function sourceNotice(report: VerificationReport): { kind: 'alert' | 'note' | 'ok'; title: string; text: string } {
  const check = report.checks.find((c) => c.id === 'source.unchanged');
  if (report.sourceUnchanged === 'yes') return { kind: 'ok', ...SOURCE_TEXT.yes };
  if (report.sourceUnchanged === 'changed') return { kind: 'alert', ...SOURCE_TEXT.changed };
  // Contrôle non exécuté (ex. arrêt au contrôle préalable) : simple mention, pas d'alerte.
  if (!check || check.status === 'skipped') {
    return { kind: 'note', title: 'Surveillance de la source', text: check?.detail ?? 'Non démarrée.' };
  }
  return { kind: 'alert', title: SOURCE_TEXT.unknown.title, text: `${check.detail} ${SOURCE_TEXT.unknown.text}` };
}

/* ------------------------------------------------------------------ */
/* Destination                                                         */
/* ------------------------------------------------------------------ */

export const DEST_STATE_LABELS: Record<DestinationState, string> = {
  untouched: 'Intacte',
  partial: 'Partielle',
  complete: 'Complète',
  not_applicable: 'Sans objet',
};

export const DEST_STATE_TONE: Record<DestinationState, Tone> = {
  untouched: 'secondary',
  partial: 'warning',
  complete: 'success',
  not_applicable: 'outline',
};

/* ------------------------------------------------------------------ */
/* Durées                                                              */
/* ------------------------------------------------------------------ */

/** Durée réelle : `durationMs` final, sinon temps écoulé depuis le démarrage (horloge réelle). */
export function elapsedMs(op: Pick<Operation, 'startedAt' | 'durationMs' | 'status'> | null, now: number): number | null {
  if (!op) return null;
  if (typeof op.durationMs === 'number') return op.durationMs;
  if (!op.startedAt) return null;
  if (isTerminal(op.status)) return null;
  const start = Date.parse(op.startedAt);
  return Number.isFinite(start) ? Math.max(0, now - start) : null;
}

/* ------------------------------------------------------------------ */
/* Noms de bases (miroir des règles serveur, messages en français)     */
/* ------------------------------------------------------------------ */

const MAX_DB_NAME_BYTES = 63;
const RESERVED = ['admin', 'local', 'config'];
const DEST_FORBIDDEN = ['/', '\\', '.', ' ', '"', '$', '\0', '*', '<', '>', ':', '|', '?'];

function describeChar(c: string): string {
  if (c === '\0') return 'caractère nul';
  if (c === ' ') return 'espace';
  return `« ${c} »`;
}

/** Valide un nom de base de destination ; `null` si valide, sinon le motif en français. */
export function destinationDbNameError(name: string): string | null {
  if (name.length === 0) return 'Saisir un nom de base.';
  if (new TextEncoder().encode(name).length > MAX_DB_NAME_BYTES) return `Trop long : ${MAX_DB_NAME_BYTES} octets au maximum.`;
  const bad = DEST_FORBIDDEN.find((c) => name.includes(c));
  if (bad !== undefined) return `Caractère interdit : ${describeChar(bad)}.`;
  if (/[\u0000-\u001f\u007f]/.test(name)) return 'Les caractères de contrôle ne sont pas autorisés.';
  if (RESERVED.includes(name.toLowerCase())) return `« ${name} » est une base système et ne peut pas être utilisée.`;
  return null;
}

export const SYSTEM_DBS = new Set(RESERVED);

/** État d'un outil MongoDB détecté (codes du serveur -> libellés). */
export const TOOL_STATUS_LABELS: Record<string, string> = {
  found: 'Trouvé',
  outdated: 'Obsolète',
  missing: 'Introuvable',
  error: 'Erreur',
  unknown: 'Inconnu',
};
export function toolStatusLabel(status: string): string {
  return TOOL_STATUS_LABELS[status] ?? status;
}

/** Origine d'une sauvegarde (codes du serveur -> libellés). */
export const BACKUP_ORIGIN_LABELS: Record<string, string> = {
  backup: 'Manuelle',
  migration: 'Migration',
  import: 'Import',
};
export function backupOriginLabel(origin: string): string {
  return BACKUP_ORIGIN_LABELS[origin] ?? origin;
}

/** État d'une archive de sauvegarde (codes du serveur -> libellés). */
export const BACKUP_STATUS_LABELS: Record<string, string> = {
  ok: 'Intacte',
  corrupted: 'Corrompue',
  missing: 'Manquante',
};
export function backupStatusLabel(status: string): string {
  return BACKUP_STATUS_LABELS[status] ?? status;
}

/** Libellé affiché d'un type de collection (le code du serveur reste la valeur). */
export const COLLECTION_TYPE_LABELS: Record<string, string> = {
  collection: 'collection',
  view: 'vue',
  timeseries: 'série temporelle',
};
export function collectionTypeLabel(type: string): string {
  return COLLECTION_TYPE_LABELS[type] ?? type;
}

/** Libellé court d'une sélection de collections. */
export function collectionsLabel(collections: string[] | 'all' | undefined | null): string {
  if (!collections || collections === 'all') return 'Toutes les collections';
  return collections.length === 1 ? '1 collection' : `${collections.length} collections`;
}
