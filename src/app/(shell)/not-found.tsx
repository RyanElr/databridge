import Link from 'next/link';
import { Compass } from 'lucide-react';
import { EmptyState } from '@/components/common/EmptyState';
import { PageContainer } from '@/components/common/Page';
import { Button } from '@/components/ui/button';

export default function NotFound() {
  return (
    <PageContainer>
      <EmptyState
        icon={Compass}
        title="Page introuvable"
        description="Cette page n’existe pas ou a été déplacée."
        action={
          <Button asChild variant="outline" size="sm">
            <Link href="/overview">Retour à la vue d’ensemble</Link>
          </Button>
        }
      />
    </PageContainer>
  );
}
