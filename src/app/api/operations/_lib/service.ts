import { z } from 'zod';
import type { LogEntry } from '@/server/history/repositories/logs';
import type { OperationCollectionRecord, StoredOperation } from '@/server/history/repositories/operations';
import { ApiError, ErrorCodes, notFound } from '@/server/http/apiErrors';
import { formatSse, parseLastEventId } from '@/server/operations/eventBus';
import { emptyProgress } from '@/server/operations/progress';
import { registerShutdownHook } from '@/server/operations/cleanup';
import { getRuntime } from '@/server/runtime';
import type { BackupRecord, Operation, OperationEvent, ProgressState, ReportKind } from '@/server/types';
import { TERMINAL_STATUSES } from '@/server/types';
import { idSchema } from '@/server/validation/names';

/**
 * Logique des routes « operations » : liste, détail, journaux, annulation, flux SSE.
 * Lecture de SQLite et du registre en mémoire (plus frais pour une opération en cours).
 */

export const OPERATION_TYPES = ['migration', 'backup', 'restore', 'compare', 'import'] as const;
export const OPERATION_STATUSES = ['queued', 'running', 'cancelling', 'cancelled', 'failed', 'succeeded', 'interrupted'] as const;

export const operationParamsSchema = z.object({ id: idSchema });

export const listQuerySchema = z
  .object({
    type: z.enum(OPERATION_TYPES).optional(),
    status: z.enum(OPERATION_STATUSES).optional(),
    limit: z.coerce.number().int().min(1).max(200).default(50),
    offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
  })
  .strict();

export const logsQuerySchema = z
  .object({
    afterId: z.coerce.number().int().min(0).default(0),
    limit: z.coerce.number().int().min(1).max(1000).default(200),
    level: z.enum(['info', 'warn', 'error']).optional(),
  })
  .strict();

/** Opération telle que renvoyée par l'API (sans paramètres internes). */
export interface OperationView extends Operation {
  docsDone: number;
  bytesDone: number;
  /** Paramètres non sensibles (niveau de comparaison, réglages…). */
  params: Record<string, unknown>;
}

function isTerminal(status: Operation['status']): boolean {
  return TERMINAL_STATUSES.includes(status);
}

function stripStored(s: StoredOperation): Operation {
  const { params: _p, docsDone: _d, bytesDone: _b, ...op } = s;
  return op;
}

/** Opération courante : registre (état vivant) fusionné avec SQLite ; `null` si inconnue. */
export function findOperation(id: string): OperationView | null {
  const rt = getRuntime();
  const stored = rt.history().operations.get(id);
  const live = rt.registry().get(id);
  if (!stored && !live) return null;
  const base: OperationView = stored
    ? { ...stripStored(stored), params: stored.params, docsDone: stored.docsDone, bytesDone: stored.bytesDone }
    : { ...(live as Operation), params: {}, docsDone: 0, bytesDone: 0 };
  if (live) {
    // L'état en mémoire prime (statut, étape, destState, dates) ; les références persistées restent.
    return { ...base, ...live, sourceRef: base.sourceRef ?? live.sourceRef, destRef: base.destRef ?? live.destRef };
  }
  return base;
}

export function getOperationOr404(id: string): OperationView {
  const op = findOperation(id);
  if (!op) throw notFound('Opération introuvable.');
  return op;
}

function toPlainOperation(v: OperationView): Operation {
  const { params: _p, docsDone: _d, bytesDone: _b, ...op } = v;
  return op;
}

/**
 * Dernière progression connue, JAMAIS `null` : dernier événement `progress` du bus (opération
 * suivie par ce processus), sinon reconstituée depuis ce qui est persisté dans SQLite
 * (compteurs et état par collection au moment de l'arrêt). Une progression reconstituée n'a
 * pas de fraction d'étape ni de temps restant (`null` : non mesurés).
 */
export function latestProgress(id: string, op?: OperationView): ProgressState {
  const rt = getRuntime();
  const { events } = rt.bus.eventsSince(id, 0);
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i] as OperationEvent;
    if (e.type === 'progress' && e.progress) return e.progress;
  }
  const view = op ?? findOperation(id);
  return storedProgress(view, rt.history().operations.listCollections(id));
}

/** Progression reconstituée depuis l'historique (aucune valeur inventée). */
export function storedProgress(
  view: Pick<OperationView, 'docsDone' | 'bytesDone' | 'durationMs'> | null,
  records: OperationCollectionRecord[],
): ProgressState {
  const p = emptyProgress(view?.durationMs ?? 0);
  p.docsDone = view?.docsDone ?? 0;
  p.bytesDone = view?.bytesDone ?? 0;
  // Espace de noms affiché pendant l'exécution : la destination quand elle existe.
  p.collections = records.map((c) => ({ ns: c.targetNs ?? c.sourceNs, docsDone: c.docsDone, docsTotal: c.docsTotal, status: c.status }));
  if (records.length > 0 && records.every((c) => c.docsTotal !== null)) {
    p.docsTotal = records.reduce((s, c) => s + (c.docsTotal ?? 0), 0);
  }
  // `bytes` d'une collection = sa taille mesurée : le total n'est connu que si toutes le sont.
  if (records.length > 0 && records.every((c) => c.bytes !== null)) {
    p.bytesTotal = records.reduce((s, c) => s + (c.bytes ?? 0), 0);
  }
  return p;
}

/* ------------------------------------------------------------------ */
/* Liste et détail                                                     */
/* ------------------------------------------------------------------ */

export interface OperationListResult {
  items: OperationView[];
  total: number;
  limit: number;
  offset: number;
}

export function listOperations(q: z.output<typeof listQuerySchema>): OperationListResult {
  const rt = getRuntime();
  const stored = rt.history().operations.list({ type: q.type, status: q.status, limit: q.limit, offset: q.offset });
  const where: string[] = [];
  const args: string[] = [];
  if (q.type) {
    where.push('type = ?');
    args.push(q.type);
  }
  if (q.status) {
    where.push('status = ?');
    args.push(q.status);
  }
  const row = rt
    .history()
    .db.prepare(`SELECT COUNT(*) AS n FROM operations ${where.length ? `WHERE ${where.join(' AND ')}` : ''}`)
    .get(...args) as { n: number };
  const items = stored.map((s) => findOperation(s.id) as OperationView);
  return { items, total: row.n, limit: q.limit, offset: q.offset };
}

export interface ReportSummary {
  id: string;
  kind: ReportKind;
  result: string | null;
  createdAt: string;
}

export interface OperationDetail {
  operation: OperationView;
  collections: OperationCollectionRecord[];
  progress: ProgressState;
  reports: ReportSummary[];
  /** Rapport principal (le plus récent) lié à l'opération, désérialisé ; `null` s'il n'y en a pas. */
  report: { id: string; kind: ReportKind; result: string | null; createdAt: string; data: unknown } | null;
  /** Sauvegarde liée (ex. archive créée avant une migration), sans chemin de fichier. */
  backup: Omit<BackupRecord, 'filePath'> | null;
  logCount: number;
}

export function operationDetail(id: string): OperationDetail {
  const rt = getRuntime();
  const h = rt.history();
  const operation = getOperationOr404(id);
  const reports = h.reports.listByOperation(id);
  const latest = reports[reports.length - 1];
  let report: OperationDetail['report'] = null;
  if (latest) {
    let data: unknown = null;
    try {
      data = JSON.parse(latest.json);
    } catch {
      data = null;
    }
    report = { id: latest.id, kind: latest.kind, result: latest.result, createdAt: latest.createdAt, data };
  }
  const backupRow = h.db
    .prepare('SELECT id FROM backups WHERE op_id = ? ORDER BY created_at DESC LIMIT 1')
    .get(id) as { id: string } | undefined;
  const backupRec = backupRow ? h.backups.get(backupRow.id) : null;
  let backup: OperationDetail['backup'] = null;
  if (backupRec) {
    const { filePath: _f, ...rest } = backupRec;
    backup = rest;
  }
  return {
    operation,
    collections: h.operations.listCollections(id),
    progress: latestProgress(id, operation),
    reports: reports.map((r) => ({ id: r.id, kind: r.kind, result: r.result, createdAt: r.createdAt })),
    report,
    backup,
    logCount: h.logs.count(id),
  };
}

export interface LogsPage {
  items: LogEntry[];
  /** Curseur pour la page suivante (`afterId`). */
  nextAfterId: number;
  hasMore: boolean;
}

export function operationLogs(id: string, q: z.output<typeof logsQuerySchema>): LogsPage {
  getOperationOr404(id);
  const logs = getRuntime().history().logs;
  const items = logs.list(id, { afterId: q.afterId, limit: q.limit + 1, level: q.level });
  const hasMore = items.length > q.limit;
  const page = hasMore ? items.slice(0, q.limit) : items;
  return { items: page, nextAfterId: page.length > 0 ? (page[page.length - 1] as LogEntry).id : q.afterId, hasMore };
}

/** Libellés des statuts définitifs, pour le message de refus d'annulation. */
const TERMINAL_STATUS_LABELS: Record<string, string> = {
  succeeded: 'réussie',
  failed: 'échouée',
  cancelled: 'annulée',
  interrupted: 'interrompue',
};

export function cancelOperation(id: string): OperationView {
  const op = getOperationOr404(id);
  if (isTerminal(op.status)) {
    throw new ApiError(409, ErrorCodes.CONFLICT, `Opération déjà terminée (${TERMINAL_STATUS_LABELS[op.status] ?? op.status}) : rien à annuler.`);
  }
  const res = getRuntime().registry().cancel(id);
  if (!res) {
    throw new ApiError(409, ErrorCodes.CONFLICT, 'Cette opération ne s’exécute pas dans ce processus et ne peut pas être annulée.');
  }
  return findOperation(id) as OperationView;
}

/* ------------------------------------------------------------------ */
/* Flux SSE                                                            */
/* ------------------------------------------------------------------ */

export const SSE_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'Content-Type': 'text/event-stream; charset=utf-8',
  // `no-transform` : ni compression ni mise en tampon par Next ou un intermédiaire (le
  // compresseur de Next respecte cette directive) ; `no-cache, no-store` : jamais en cache.
  'Cache-Control': 'no-cache, no-store, no-transform',
  'X-Accel-Buffering': 'no',
});

/**
 * Flux `text/event-stream` d'une opération :
 * - première connexion : `snapshot` (état complet) puis événements en direct ;
 * - reprise (`Last-Event-ID`) : événements manqués rejoués depuis le tampon, ou `snapshot` si trou ;
 * - opération terminée : événements manqués (ou `snapshot`) puis fermeture ;
 * - `heartbeat` toutes les 15 s ; fermeture propre à la déconnexion du client, à la fin
 *   de l'opération et à l'arrêt du serveur.
 */
export function operationEventsResponse(req: Request, id: string, heartbeatMs?: number): Response {
  const rt = getRuntime();
  getOperationOr404(id);
  const lastSeq = parseLastEventId(req.headers.get('last-event-id'));
  const encoder = new TextEncoder();
  const snapshot = () => {
    const op = findOperation(id);
    return op ? { operation: toPlainOperation(op), progress: latestProgress(id, op) } : null;
  };

  let stop: () => void = () => {};
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      let unsubscribe: () => void = () => {};
      let unhook: () => void = () => {};
      const close = () => {
        if (closed) return;
        closed = true;
        unsubscribe();
        unhook();
        req.signal.removeEventListener('abort', close);
        try {
          controller.close();
        } catch {
          // déjà fermé
        }
      };
      stop = close;
      const send = (text: string) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(text));
        } catch {
          close();
        }
      };
      const sendEvent = (e: OperationEvent) => send(formatSse(e));
      const sendSnapshot = () => {
        const snap = snapshot();
        if (snap) sendEvent({ type: 'snapshot', opId: id, seq: rt.bus.lastSeq(id), ts: Date.now(), ...snap });
      };

      if (req.signal.aborted) {
        close();
        return;
      }
      // Commentaire initial : les en-têtes partent tout de suite, sans attendre un événement.
      send(': stream open\n\n');

      const live = rt.registry().get(id);
      if (!live || isTerminal(live.status)) {
        const since = lastSeq !== undefined ? rt.bus.eventsSince(id, lastSeq) : null;
        if (since && !since.gap && since.events.length > 0) since.events.forEach(sendEvent);
        else sendSnapshot();
        close();
        return;
      }

      const sub = rt.bus.subscribe(id, sendEvent, {
        lastSeq,
        snapshot,
        ...(heartbeatMs !== undefined ? { heartbeatMs } : {}),
        // Appelé après l'événement de statut final : on ferme au tour suivant.
        onClose: () => queueMicrotask(close),
      });
      unsubscribe = () => sub.unsubscribe();
      unhook = registerShutdownHook(close);
      req.signal.addEventListener('abort', close, { once: true });
      if (rt.bus.isClosed(id)) queueMicrotask(close);
    },
    cancel() {
      stop();
    },
  });
  return new Response(stream, { status: 200, headers: SSE_HEADERS });
}
