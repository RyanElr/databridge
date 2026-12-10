import { Suspense } from 'react';
import { ActivityView } from '@/components/activity/ActivityView';
import { PageContainer } from '@/components/common/Page';
import { TableSkeleton } from '@/components/common/Skeletons';

export const metadata = { title: 'Activité' };

export default function ActivityPage() {
  return (
    <PageContainer wide>
      <Suspense fallback={<TableSkeleton rows={5} columns={6} />}>
        <ActivityView />
      </Suspense>
    </PageContainer>
  );
}
