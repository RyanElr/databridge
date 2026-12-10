import Link from 'next/link';

export default function RootNotFound() {
  return (
    <main className="flex min-h-dvh flex-col items-center justify-center gap-3 p-6 text-center">
      <h1 className="text-lg font-semibold">Page introuvable</h1>
      <Link href="/overview" className="text-sm text-primary underline-offset-4 hover:underline">
        Retour à la vue d’ensemble
      </Link>
    </main>
  );
}
