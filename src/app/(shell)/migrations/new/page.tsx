import { Suspense } from 'react';
import { PageContainer, PageHeader } from '@/components/common/Page';
import { CardSkeleton } from '@/components/common/Skeletons';
import { MigrationWizard } from '@/components/migrations/MigrationWizard';

export const metadata = { title: 'Nouvelle migration' };

export default function MigrationsNewPage() {
  return (
    <PageContainer>
      <PageHeader title="Nouvelle migration" description="Copier une base source dans une nouvelle base de destination vide, en six étapes." />
      <Suspense fallback={<CardSkeleton />}>
        <MigrationWizard />
      </Suspense>
    </PageContainer>
  );
}
