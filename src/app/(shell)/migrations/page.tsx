import { PageContainer } from '@/components/common/Page';
import { MigrationsView } from '@/components/migrations/MigrationsView';

export const metadata = { title: 'Migrations' };

export default function MigrationsPage() {
  return (
    <PageContainer>
      <MigrationsView />
    </PageContainer>
  );
}
