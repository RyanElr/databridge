/**
 * Transferts de fichiers du navigateur :
 * - export d'un rapport (GET authentifié par le jeton, donc `fetch` puis lien `blob:`) ;
 * - téléchargement d'une sauvegarde par ticket à usage unique (lien direct, sans jeton) ;
 * - import d'une archive par `XMLHttpRequest` (seul moyen d'obtenir la progression RÉELLE
 *   de l'envoi : `upload.onprogress`).
 */
import { ApiClientError, baseHeaders, newIdempotencyKey } from './api';
import { backupsApi, type ImportResult } from './operations';

export type ReportFormat = 'json' | 'md' | 'csv';
export const REPORT_FORMATS: { value: ReportFormat; label: string }[] = [
  { value: 'json', label: 'JSON' },
  { value: 'md', label: 'Markdown' },
  { value: 'csv', label: 'CSV' },
];

/** Nom de fichier tiré de `Content-Disposition` (forme simple `filename="…"`). */
export function fileNameFromDisposition(header: string | null, fallback: string): string {
  if (!header) return fallback;
  const m = /filename="([^"]+)"/i.exec(header) ?? /filename=([^;]+)/i.exec(header);
  const name = m?.[1]?.trim();
  return name && /^[A-Za-z0-9._-]+$/.test(name) ? name : fallback;
}

function triggerDownload(href: string, fileName?: string): void {
  const a = document.createElement('a');
  a.href = href;
  if (fileName) a.download = fileName;
  a.rel = 'noopener';
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

async function readError(res: Response): Promise<ApiClientError> {
  try {
    const p = (await res.json()) as { error?: { code?: string; message?: string; details?: unknown } };
    return new ApiClientError(res.status, p.error?.code ?? 'HTTP_ERROR', p.error?.message ?? `Erreur HTTP ${res.status}.`, p.error?.details);
  } catch {
    return new ApiClientError(res.status, 'HTTP_ERROR', `Erreur HTTP ${res.status}.`);
  }
}

/** Exporte un rapport enregistré (JSON, Markdown ou CSV) et le propose au téléchargement. */
export async function downloadReport(reportId: string, format: ReportFormat): Promise<string> {
  const headers = baseHeaders();
  headers.set('Accept', '*/*');
  let res: Response;
  try {
    res = await fetch(`/api/reports/${encodeURIComponent(reportId)}/export?format=${format}`, {
      headers,
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'error',
    });
  } catch {
    throw new ApiClientError(0, 'NETWORK_ERROR', 'Le service local est injoignable.');
  }
  if (!res.ok) throw await readError(res);
  const blob = await res.blob();
  const fileName = fileNameFromDisposition(res.headers.get('content-disposition'), `report-${reportId}.${format}`);
  const url = URL.createObjectURL(blob);
  try {
    triggerDownload(url, fileName);
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }
  return fileName;
}

/** Télécharge une sauvegarde : ticket à usage unique (60 s) puis lien direct en flux. */
export async function downloadBackup(backupId: string): Promise<void> {
  const ticket = await backupsApi.downloadTicket(backupId);
  if (!ticket.url.startsWith('/api/backups/')) throw new ApiClientError(0, 'INVALID_RESPONSE', 'Lien de téléchargement inattendu.');
  triggerDownload(ticket.url);
}

export interface UploadProgress {
  loaded: number;
  /** `null` si le navigateur ne connaît pas la taille totale. */
  total: number | null;
}

export interface UploadHandle {
  promise: Promise<ImportResult>;
  abort: () => void;
}

/**
 * Téléverse une archive (`multipart/form-data`, champ `file`) vers `/api/backups/import`.
 * `onProgress` reçoit les octets RÉELLEMENT envoyés ; `onUploaded` est appelé quand tout
 * le fichier est parti (le serveur inspecte alors l'archive avant de répondre).
 */
export function uploadArchive(
  file: File,
  opts: { idempotencyKey?: string; onProgress?: (p: UploadProgress) => void; onUploaded?: () => void } = {},
): UploadHandle {
  const xhr = new XMLHttpRequest();
  const promise = new Promise<ImportResult>((resolve, reject) => {
    xhr.open('POST', '/api/backups/import');
    const headers = baseHeaders();
    headers.forEach((value, key) => xhr.setRequestHeader(key, value));
    xhr.setRequestHeader('Idempotency-Key', opts.idempotencyKey ?? newIdempotencyKey());
    xhr.responseType = 'text';
    xhr.upload.onprogress = (e) => opts.onProgress?.({ loaded: e.loaded, total: e.lengthComputable ? e.total : null });
    xhr.upload.onload = () => opts.onUploaded?.();
    xhr.onerror = () => reject(new ApiClientError(0, 'NETWORK_ERROR', 'L’envoi a échoué : le service local est injoignable.'));
    xhr.onabort = () => reject(new DOMException('Envoi annulé.', 'AbortError'));
    xhr.onload = () => {
      let payload: { ok?: boolean; data?: ImportResult; error?: { code?: string; message?: string; details?: unknown } } = {};
      try {
        payload = JSON.parse(xhr.responseText) as typeof payload;
      } catch {
        reject(new ApiClientError(xhr.status, 'INVALID_RESPONSE', `Réponse illisible (HTTP ${xhr.status}).`));
        return;
      }
      if (xhr.status >= 200 && xhr.status < 300 && payload.ok === true && payload.data) {
        resolve(payload.data);
        return;
      }
      reject(
        new ApiClientError(
          xhr.status,
          payload.error?.code ?? 'HTTP_ERROR',
          payload.error?.message ?? `Erreur HTTP ${xhr.status}.`,
          payload.error?.details,
        ),
      );
    };
    const form = new FormData();
    form.append('file', file, file.name);
    xhr.send(form);
  });
  return { promise, abort: () => xhr.abort() };
}
