import { PageContainer } from '@/components/common/Page';
import { ConnectionDetail } from '@/components/connections/ConnectionDetail';

export const metadata = { title: 'Connexion' };

export default async function ConnectionPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return (
    <PageContainer>
      <ConnectionDetail id={id} />
    </PageContainer>
  );
}
