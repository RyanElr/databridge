import { cn } from '@/lib/utils';

/** Marque de l'application : deux bases reliées (SVG local, aucune ressource externe). */
export function BrandMark({ className }: { className?: string }) {
  return (
    <span
      className={cn(
        'flex size-7 shrink-0 items-center justify-center rounded-md border border-primary/25 bg-primary/10 text-primary',
        className,
      )}
      aria-hidden
    >
      <svg viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <ellipse cx="6.5" cy="6" rx="3.5" ry="1.75" />
        <path d="M3 6v5c0 .97 1.57 1.75 3.5 1.75S10 11.97 10 11V6" />
        <ellipse cx="17.5" cy="13" rx="3.5" ry="1.75" />
        <path d="M14 13v5c0 .97 1.57 1.75 3.5 1.75S21 18.97 21 18v-5" />
        <path d="M10 8.5h2.5a2 2 0 0 1 2 2V11" />
      </svg>
    </span>
  );
}
