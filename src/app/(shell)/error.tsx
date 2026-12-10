'use client';

import { AlertTriangle } from 'lucide-react';
import { EmptyState } from '@/components/common/EmptyState';
import { PageContainer } from '@/components/common/Page';
import { Button } from '@/components/ui/button';

export default function ShellError({ reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <PageContainer>
      <EmptyState
        icon={AlertTriangle}
        title="Une erreur est survenue"
        description="Cette page n’a pas pu être affichée. Aucune opération n’a été lancée."
        action={
          <Button variant="outline" size="sm" onClick={reset}>
            Réessayer
          </Button>
        }
      />
    </PageContainer>
  );
}
