import { cookies } from 'next/headers';
import { AppShell } from '@/components/layout/AppShell';
import { SIDEBAR_COOKIE } from '@/lib/theme';

export default async function ShellLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  const collapsed = (await cookies()).get(SIDEBAR_COOKIE)?.value === 'collapsed';
  return <AppShell initialCollapsed={collapsed}>{children}</AppShell>;
}
