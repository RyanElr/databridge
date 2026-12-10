import { PageContainer } from '@/components/common/Page';
import { ConnectionsView } from '@/components/connections/ConnectionsView';

export const metadata = { title: 'Connexions' };

export default function ConnectionsPage() {
  return (
    <PageContainer>
      <ConnectionsView />
    </PageContainer>
  );
}
