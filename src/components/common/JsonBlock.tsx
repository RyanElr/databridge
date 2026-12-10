import { cn } from '@/lib/utils';
import { CopyButton } from './CopyButton';

/** Bloc JSON en lecture seule (options, validateurs). */
export function JsonBlock({ value, className }: { value: unknown; className?: string }) {
  const text = JSON.stringify(value, null, 2) ?? 'null';
  return (
    <div className={cn('group relative rounded-md border bg-muted/30', className)}>
      <CopyButton value={text} label="Copier le JSON" className="absolute top-1.5 right-1.5 opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100" />
      <pre className="max-h-80 overflow-auto p-3 font-mono text-xs leading-relaxed text-foreground/90">{text}</pre>
    </div>
  );
}
