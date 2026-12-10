import { Suspense } from 'react';
import { PageContainer } from '@/components/common/Page';
import { CardSkeleton } from '@/components/common/Skeletons';
import { RestoreView } from '@/components/restore/RestoreView';

export const metadata = { title: 'Restauration' };

export default function RestorePage() {
  return (
    <PageContainer>
      <Suspense fallback={<CardSkeleton />}>
        <RestoreView />
      </Suspense>
    </PageContainer>
  );
}
