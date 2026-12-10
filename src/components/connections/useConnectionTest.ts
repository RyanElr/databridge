'use client';

import { useCallback, useRef, useState } from 'react';
import { toast } from 'sonner';
import { errorMessage } from '@/lib/client/api';
import { connectionsApi } from '@/lib/client/connections';
import type { TestState } from './TestResult';

/** Test d'une connexion enregistrée (POST /api/connections/[id]/test), un seul à la fois par profil. */
export function useConnectionTest(onDone?: () => void) {
  const [states, setStates] = useState<Record<string, TestState>>({});
  const running = useRef(new Set<string>());

  const runTest = useCallback(
    async (id: string, name: string) => {
      if (running.current.has(id)) return;
      running.current.add(id);
      setStates((prev) => ({ ...prev, [id]: { kind: 'running' } }));
      try {
        const result = await connectionsApi.test(id);
        if (!result.ok) {
          const { message, hint } = result;
          setStates((prev) => ({ ...prev, [id]: { kind: 'failure', message, ...(hint ? { hint } : {}) } }));
          toast.error(`Échec de la connexion : ${name}`, { description: message });
        } else {
          setStates((prev) => ({ ...prev, [id]: { kind: 'success', result } }));
          toast.success(`Connexion réussie : ${name}`, {
            description: result.serverInfo ? `MongoDB ${result.serverInfo.version.raw}` : undefined,
          });
        }
      } catch (err) {
        const message = errorMessage(err);
        setStates((prev) => ({ ...prev, [id]: { kind: 'failure', message } }));
        toast.error(`Échec de la connexion : ${name}`, { description: message });
      } finally {
        running.current.delete(id);
        onDone?.();
      }
    },
    [onDone],
  );

  return { states, runTest };
}
