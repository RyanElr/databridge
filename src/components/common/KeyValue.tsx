import { cn } from '@/lib/utils';

export function KeyValueList({ className, ...props }: React.ComponentProps<'dl'>) {
  return <dl className={cn('grid grid-cols-[minmax(7rem,auto)_1fr] gap-x-6 gap-y-2.5 text-sm', className)} {...props} />;
}

export function KeyValue({ label, children, mono = false }: { label: React.ReactNode; children: React.ReactNode; mono?: boolean }) {
  return (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className={cn('min-w-0 break-words', mono && 'font-mono text-[13px]')}>{children}</dd>
    </>
  );
}
