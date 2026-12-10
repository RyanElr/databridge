'use client';

import { useCallback, useState } from 'react';
import { Menu } from 'lucide-react';
import { ThemeToggle } from '@/components/theme/ThemeToggle';
import { Button } from '@/components/ui/button';
import { Sheet, SheetContent, SheetDescription, SheetTitle } from '@/components/ui/sheet';
import { SIDEBAR_COOKIE } from '@/lib/theme';
import { cn } from '@/lib/utils';
import { BrandMark } from './BrandMark';
import { Sidebar } from './Sidebar';

const ONE_YEAR = 60 * 60 * 24 * 365;

/**
 * Coque de l'application : barre latérale fixe (repliable) sur grand écran,
 * barre supérieure + tiroir sur petit écran.
 */
export function AppShell({ initialCollapsed, children }: { initialCollapsed: boolean; children: React.ReactNode }) {
  const [collapsed, setCollapsed] = useState(initialCollapsed);
  const [mobileOpen, setMobileOpen] = useState(false);

  const toggleCollapsed = useCallback(() => {
    setCollapsed((prev) => {
      const next = !prev;
      document.cookie = `${SIDEBAR_COOKIE}=${next ? 'collapsed' : 'expanded'}; Path=/; Max-Age=${ONE_YEAR}; SameSite=Strict`;
      return next;
    });
  }, []);

  return (
    <div className="flex min-h-dvh">
      <a
        href="#main"
        className="sr-only z-50 rounded-md bg-background px-3 py-2 text-sm focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:ring-[3px] focus:ring-ring/40"
      >
        Aller au contenu
      </a>

      <aside
        className={cn(
          'sticky top-0 hidden h-dvh shrink-0 border-r border-sidebar-border transition-[width] duration-200 ease-out md:block',
          collapsed ? 'w-14' : 'w-60',
        )}
        data-collapsed={collapsed}
      >
        <Sidebar collapsed={collapsed} onToggleCollapsed={toggleCollapsed} />
      </aside>

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-30 flex h-12 items-center gap-2 border-b bg-background/85 px-3 backdrop-blur md:hidden">
          <Button variant="ghost" size="icon-sm" onClick={() => setMobileOpen(true)} aria-label="Ouvrir la navigation">
            <Menu />
          </Button>
          <BrandMark className="size-6" />
          <span className="text-sm font-semibold tracking-tight">DataBridge</span>
          <ThemeToggle className="ml-auto" />
        </header>

        <Sheet open={mobileOpen} onOpenChange={setMobileOpen}>
          <SheetContent side="left" className="w-72 p-0" showCloseButton={false}>
            <SheetTitle className="sr-only">Navigation</SheetTitle>
            <SheetDescription className="sr-only">Sections principales de DataBridge</SheetDescription>
            <Sidebar variant="drawer" onNavigate={() => setMobileOpen(false)} />
          </SheetContent>
        </Sheet>

        <main id="main" className="flex-1">
          {children}
        </main>
      </div>
    </div>
  );
}
