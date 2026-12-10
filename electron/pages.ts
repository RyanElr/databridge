/**
 * Pages locales sans script (URL `data:`) : démarrage, erreur, arrêt.
 * Langue : français, comme l'interface de l'application.
 */

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);
}

function page(title: string, body: string): string {
  const html = `<!doctype html>
<html lang="fr"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>${escapeHtml(title)}</title>
<style>
  :root { color-scheme: dark; }
  body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
         background: #0d0f0e; color: #e7ece9; font: 14px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
  main { max-width: 720px; padding: 32px; }
  h1 { font-size: 20px; margin: 0 0 12px; }
  h1 span { color: #34d399; }
  p { color: #b4bdb8; margin: 8px 0; }
  pre { background: #161a18; border: 1px solid #262c29; border-radius: 8px; padding: 12px; max-height: 320px;
        overflow: auto; white-space: pre-wrap; word-break: break-word; font: 12px/1.45 ui-monospace, Menlo, monospace; color: #cfd6d2; }
  code { font: 12px ui-monospace, Menlo, monospace; color: #cfd6d2; }
</style></head><body><main>${body}</main></body></html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

export function startingPage(): string {
  return page('DataBridge', '<h1><span>DataBridge</span></h1><p>Démarrage du serveur local…</p>');
}

export function stoppingPage(activeOperations: number): string {
  const ops =
    activeOperations > 0
      ? `<p>Annulation ${activeOperations === 1 ? 'de l’opération en cours' : `des ${activeOperations} opérations en cours`}. Les outils MongoDB sont en cours d’arrêt ; cela peut prendre quelques secondes.</p>`
      : '';
  return page('DataBridge', `<h1><span>DataBridge</span></h1><p>Arrêt du serveur local…</p>${ops}`);
}

export function errorPage(input: { title: string; message: string; logTail?: string; dataDir?: string }): string {
  const log = input.logTail && input.logTail.trim() !== '' ? `<p>Derniers messages du serveur :</p><pre>${escapeHtml(input.logTail)}</pre>` : '';
  const dir = input.dataDir ? `<p>Dossier des données : <code>${escapeHtml(input.dataDir)}</code></p>` : '';
  return page(
    'DataBridge – Erreur',
    `<h1>${escapeHtml(input.title)}</h1><p>${escapeHtml(input.message)}</p>${dir}${log}
<p>Choisir <b>Fichier › Relancer</b> pour réessayer.</p>`,
  );
}
