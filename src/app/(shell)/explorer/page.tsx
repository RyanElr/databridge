import { Suspense } from 'react';
import { PageContainer } from '@/components/common/Page';
import { TableSkeleton } from '@/components/common/Skeletons';
import { ExplorerView } from '@/components/explorer/ExplorerView';

export const metadata = { title: 'Explorateur' };

export default function ExplorerPage() {
  return (
    <PageContainer wide>
      <Suspense fallback={<TableSkeleton rows={4} columns={4} />}>
        <ExplorerView />
      </Suspense>
    </PageContainer>
  );
}
