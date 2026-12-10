import { PageContainer } from '@/components/common/Page';
import { OperationHeader } from '@/components/operations/OperationHeader';
import { OperationProgress } from '@/components/operations/OperationProgress';

export const metadata = { title: 'Migration' };

export default async function MigrationDetailPage({ params }: { params: Promise<{ opId: string }> }) {
  const { opId } = await params;
  return (
    <PageContainer>
      <OperationHeader opId={opId} back={{ href: '/migrations', label: 'Migrations' }} />
      <OperationProgress key={opId} opId={opId} />
    </PageContainer>
  );
}
