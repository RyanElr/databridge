import { Suspense } from 'react';
import { BackupsView } from '@/components/backups/BackupsView';
import { PageContainer } from '@/components/common/Page';
import { TableSkeleton } from '@/components/common/Skeletons';

export const metadata = { title: 'Sauvegardes' };

export default function BackupsPage() {
  return (
    <PageContainer wide>
      <Suspense fallback={<TableSkeleton rows={4} columns={6} />}>
        <BackupsView />
      </Suspense>
    </PageContainer>
  );
}
