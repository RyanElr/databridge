'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { api, isAbortError, newIdempotencyKey } from './api';

export type QueryState<T> =
  | { status: 'loading'; data: T | null; error: null }
  | { status: 'success'; data: T; error: null }
  | { status: 'error'; data: T | null; error: unknown };

/**
 * Chargement asynchrone annulable. `key` null : rien n'est chargé ; changer `key` relance.
 * `reload()` relance la requête en gardant les données précédentes affichées.
 */
export function useAsyncQuery<T>(
  key: string | null,
  fetcher: (signal: AbortSignal) => Promise<T>,
): QueryState<T> & { reload: () => void } {
  const [state, setState] = useState<QueryState<T>>({ status: 'loading', data: null, error: null });
  const [nonce, setNonce] = useState(0);
  const fetcherRef = useRef(fetcher);
  useEffect(() => {
    fetcherRef.current = fetcher;
  });

  useEffect(() => {
    if (key === null) return;
    const ctrl = new AbortController();
    // Démarrage d'un chargement : l'état « loading » garde les données précédentes.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setState((prev) => ({ status: 'loading', data: prev.data, error: null }));
    fetcherRef
      .current(ctrl.signal)
      .then((data) => {
        if (!ctrl.signal.aborted) setState({ status: 'success', data, error: null });
      })
      .catch((error: unknown) => {
        if (ctrl.signal.aborted || isAbortError(error)) return;
        setState((prev) => ({ status: 'error', data: prev.data, error }));
      });
    return () => ctrl.abort();
  }, [key, nonce]);

  const reload = useCallback(() => setNonce((n) => n + 1), []);
  return { ...state, reload };
}

/** Lecture GET d'une ressource de l'API (`path` null : rien n'est chargé). */
export function useApiQuery<T>(path: string | null): QueryState<T> & { reload: () => void } {
  return useAsyncQuery<T>(path, (signal) => api.get<T>(path as string, { signal }));
}

/**
 * Protection contre la double soumission :
 * - un seul envoi à la fois (verrou synchrone : deux clics rapprochés ne partent jamais deux fois) ;
 * - `pending` pour désactiver le bouton pendant l'envoi ;
 * - une `Idempotency-Key` par intention, réutilisée pour une nouvelle tentative après un échec
 *   et renouvelée après un succès ou un appel à `resetKey()` (données modifiées).
 */
export function useSubmit() {
  const [pending, setPending] = useState(false);
  const lock = useRef(false);
  const key = useRef<string | null>(null);

  const run = useCallback(async <R,>(action: (idempotencyKey: string) => Promise<R>): Promise<R | undefined> => {
    if (lock.current) return undefined;
    lock.current = true;
    setPending(true);
    key.current ??= newIdempotencyKey();
    try {
      const result = await action(key.current);
      key.current = null;
      return result;
    } finally {
      lock.current = false;
      setPending(false);
    }
  }, []);

  const resetKey = useCallback(() => {
    key.current = null;
  }, []);

  return { pending, run, resetKey };
}

/** Lit une préférence d'environnement du navigateur après le montage (évite les écarts d'hydratation). */
export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(false);
  useEffect(() => {
    const mql = window.matchMedia(query);
    const update = () => setMatches(mql.matches);
    update();
    mql.addEventListener('change', update);
    return () => mql.removeEventListener('change', update);
  }, [query]);
  return matches;
}
