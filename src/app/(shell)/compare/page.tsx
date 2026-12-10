import { CompareView } from '@/components/compare/CompareView';
import { PageContainer } from '@/components/common/Page';

export const metadata = { title: 'Comparaison' };

export default function ComparePage() {
  return (
    <PageContainer>
      <CompareView />
    </PageContainer>
  );
}
