'use client';

import { useState } from 'react';
import { Check, Copy } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

export function CopyButton({ value, label = 'Copier', className }: { value: string; label?: string; className?: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Presse-papiers indisponible : aucune action.
    }
  };
  return (
    <Button type="button" variant="ghost" size="icon-sm" onClick={copy} aria-label={copied ? 'Copié' : label} className={cn('size-7', className)}>
      {copied ? <Check className="text-success" /> : <Copy />}
    </Button>
  );
}
