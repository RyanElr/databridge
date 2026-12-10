import { PageContainer } from '@/components/common/Page';
import { OperationHeader } from '@/components/operations/OperationHeader';
import { OperationProgress } from '@/components/operations/OperationProgress';

export const metadata = { title: 'Rapport de comparaison' };

export default async function CompareReportPage({ params }: { params: Promise<{ opId: string }> }) {
  const { opId } = await params;
  return (
    <PageContainer wide>
      <OperationHeader opId={opId} back={{ href: '/compare', label: 'Comparaison' }} labels={{ source: 'Base A', destination: 'Base B' }} />
      <OperationProgress key={opId} opId={opId} />
    </PageContainer>
  );
}
