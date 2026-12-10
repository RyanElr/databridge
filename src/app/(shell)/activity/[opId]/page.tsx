import { ActivityDetail } from '@/components/activity/ActivityDetail';
import { PageContainer } from '@/components/common/Page';

export const metadata = { title: 'Opération' };

export default async function ActivityDetailPage({ params }: { params: Promise<{ opId: string }> }) {
  const { opId } = await params;
  return (
    <PageContainer wide>
      <ActivityDetail key={opId} opId={opId} />
    </PageContainer>
  );
}
