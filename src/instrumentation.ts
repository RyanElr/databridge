/**
 * Initialisation du serveur (Next.js `register`, runtime Node.js uniquement) :
 * contrôle de l'adresse d'écoute, runtime, secrets, purge des temporaires orphelins,
 * opérations d'une exécution précédente marquées `interrupted`, arrêt propre.
 * Détail dans `src/server/operations/cleanup.ts`.
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  // Jamais pendant `next build` : aucune donnée locale ne doit être touchée à la compilation.
  if (process.env.NEXT_PHASE === 'phase-production-build') return;
  const { registerNodeRuntime } = await import('./server/operations/cleanup');
  await registerNodeRuntime();
  // Mode navigateur : lien d'amorçage à usage unique affiché dans le terminal (cf. sessionAuth.ts).
  const { announceSignInLink, displayOrigin } = await import('./server/security/sessionAuth');
  const { getListenPort } = await import('./server/http/localOrigin');
  announceSignInLink(displayOrigin(getListenPort()), { force: true });
}
