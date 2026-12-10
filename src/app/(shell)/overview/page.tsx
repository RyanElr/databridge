import { PageContainer } from '@/components/common/Page';
import { OverviewView } from '@/components/overview/OverviewView';

export const metadata = { title: 'Vue d’ensemble' };

export default function OverviewPage() {
  return (
    <PageContainer>
      <OverviewView />
    </PageContainer>
  );
}
