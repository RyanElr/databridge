'use client';

import * as React from 'react';
import { Progress as ProgressPrimitive } from 'radix-ui';
import { cn } from '@/lib/utils';

/** `value` null : barre indéterminée (jamais d'interpolation inventée). */
function Progress({ className, value, ...props }: React.ComponentProps<typeof ProgressPrimitive.Root>) {
  const pct = typeof value === 'number' && Number.isFinite(value) ? Math.min(100, Math.max(0, value)) : null;
  const indeterminate = pct === null;
  return (
    <ProgressPrimitive.Root
      data-slot="progress"
      value={pct}
      className={cn('relative h-1.5 w-full overflow-hidden rounded-full bg-primary/15', className)}
      {...props}
    >
      <ProgressPrimitive.Indicator
        data-slot="progress-indicator"
        className={cn(
          'h-full bg-primary transition-transform duration-300',
          indeterminate ? 'w-1/3 animate-[dbx-indeterminate_1.4s_ease-in-out_infinite]' : 'w-full flex-1',
        )}
        style={pct === null ? undefined : { transform: `translateX(-${100 - pct}%)` }}
      />
    </ProgressPrimitive.Root>
  );
}

export { Progress };
