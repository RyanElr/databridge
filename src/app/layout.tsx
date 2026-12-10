import type { Metadata, Viewport } from 'next';
import { cookies } from 'next/headers';
import { connection } from 'next/server';
import { GeistMono } from 'geist/font/mono';
import { GeistSans } from 'geist/font/sans';
import { ThemeProvider } from '@/components/theme/ThemeProvider';
import { Toaster } from '@/components/ui/sonner';
import { TooltipProvider } from '@/components/ui/tooltip';
import { parseTheme, THEME_COOKIE } from '@/lib/theme';
import { cn } from '@/lib/utils';
import { getRuntime } from '@/server/runtime';
import { CSRF_META_NAME } from '@/server/security/csrfToken';
import './globals.css';

export const metadata: Metadata = {
  title: { default: 'DataBridge', template: '%s · DataBridge' },
  description: 'Migration, sauvegarde et comparaison de bases MongoDB en local.',
  robots: { index: false, follow: false },
};

export const viewport: Viewport = {
  colorScheme: 'dark light',
  themeColor: [
    { media: '(prefers-color-scheme: dark)', color: '#0d0d0f' },
    { media: '(prefers-color-scheme: light)', color: '#fcfcfc' },
  ],
};

export default async function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  // Rendu dynamique obligatoire : jeton de session et nonce CSP propres à chaque requête.
  await connection();
  const token = getRuntime().csrfToken;
  // Thème lu côté serveur (cookie) : aucune bascule visible au chargement, aucun script en ligne.
  const theme = parseTheme((await cookies()).get(THEME_COOKIE)?.value);
  return (
    <html
      lang="fr"
      className={cn(GeistSans.variable, GeistMono.variable, theme === 'dark' && 'dark')}
      suppressHydrationWarning
    >
      <head>
        <meta name={CSRF_META_NAME} content={token} />
      </head>
      <body className="min-h-dvh font-sans">
        <ThemeProvider initialTheme={theme}>
          <TooltipProvider>
            {children}
            <Toaster />
          </TooltipProvider>
        </ThemeProvider>
      </body>
    </html>
  );
}
