'use client';

import type { HealthPayload } from '@/app/api/health/route';
import { useApiQuery } from '@/lib/client/hooks';

/** Type de coffre réellement disponible (`null` : inconnu / non initialisé). */
export function useSecretStoreKind(): HealthPayload['secretStore'] {
  const { data } = useApiQuery<HealthPayload>('/api/health');
  return data?.secretStore ?? null;
}
