import { PageContainer } from '@/components/common/Page';
import { SettingsView } from '@/components/settings/SettingsView';

export const metadata = { title: 'Réglages' };

export default function SettingsPage() {
  return (
    <PageContainer>
      <SettingsView />
    </PageContainer>
  );
}
