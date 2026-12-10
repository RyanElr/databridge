'use client';

import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Loader2, RotateCw, ScrollText } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import type { LogLine } from '@/lib/client/useOperationLogs';
import { cn } from '@/lib/utils';
import type { LogLevel } from '@/server/types';

const LEVEL_CLASS: Record<LogLevel, string> = {
  info: 'text-muted-foreground',
  warn: 'text-warning',
  error: 'text-destructive',
};

/** Libellés affichés des niveaux et des origines (les valeurs restent les codes du serveur). */
const LEVEL_LABEL: Record<LogLevel, string> = {
  info: 'info',
  warn: 'avert.',
  error: 'erreur',
};
const SOURCE_LABEL: Record<string, string> = { app: 'application' };

const timeFmt = new Intl.DateTimeFormat('fr-FR', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });

type LevelFilter = 'all' | LogLevel;

/**
 * Journal d'exécution : filtre par niveau, défilement automatique débrayable
 * (désactivé dès que l'utilisateur remonte), pagination « Afficher plus d’entrées ».
 */
export function LogViewer({
  lines,
  live,
  hasMore,
  loading,
  error,
  onLoadMore,
  onReload,
  className,
}: {
  lines: LogLine[];
  live: boolean;
  hasMore: boolean;
  loading: boolean;
  error: string | null;
  onLoadMore: () => void;
  onReload: () => void;
  className?: string;
}) {
  const [level, setLevel] = useState<LevelFilter>('all');
  const [follow, setFollow] = useState(true);
  const box = useRef<HTMLDivElement>(null);
  const followId = useId();
  const levelId = useId();

  const filtered = useMemo(() => (level === 'all' ? lines : lines.filter((l) => l.level === level)), [lines, level]);

  useEffect(() => {
    if (!follow || !box.current) return;
    box.current.scrollTop = box.current.scrollHeight;
  }, [filtered, follow]);

  const onScroll = () => {
    const el = box.current;
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
    if (!atBottom && follow) setFollow(false);
  };

  return (
    <div className={cn('overflow-hidden rounded-lg border bg-card', className)}>
      <div className="flex flex-wrap items-center gap-3 border-b px-3 py-2">
        <div className="flex items-center gap-2 text-sm font-medium">
          <ScrollText className="size-4 text-muted-foreground" aria-hidden />
          Journal d’exécution
          {live && (
            <span className="inline-flex items-center gap-1 text-xs font-normal text-primary">
              <span className="size-1.5 animate-pulse rounded-full bg-primary" aria-hidden /> en direct
            </span>
          )}
        </div>
        <div className="ml-auto flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-2">
            <Label htmlFor={levelId} className="text-xs font-normal text-muted-foreground">
              Niveau
            </Label>
            <Select value={level} onValueChange={(v) => setLevel(v as LevelFilter)}>
              <SelectTrigger id={levelId} size="sm" className="w-40" data-testid="log-level-filter">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Tous</SelectItem>
                <SelectItem value="info">Info</SelectItem>
                <SelectItem value="warn">Avertissements</SelectItem>
                <SelectItem value="error">Erreurs</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="flex items-center gap-2">
            <Switch id={followId} checked={follow} onCheckedChange={setFollow} />
            <Label htmlFor={followId} className="text-xs font-normal text-muted-foreground">
              Défilement automatique
            </Label>
          </div>
          <Button variant="ghost" size="icon-sm" onClick={onReload} aria-label="Recharger le journal" disabled={loading}>
            {loading ? <Loader2 className="animate-spin" /> : <RotateCw />}
          </Button>
        </div>
      </div>
      <div
        ref={box}
        onScroll={onScroll}
        className="h-72 overflow-auto bg-muted/20 px-3 py-2 font-mono text-xs leading-relaxed"
        role="log"
        aria-live={live ? 'polite' : 'off'}
        aria-label="Journal d’exécution"
        tabIndex={0}
        data-testid="log-viewer"
      >
        {error && <p className="mb-2 text-destructive">Impossible de charger le journal enregistré&nbsp;: {error}</p>}
        {filtered.length === 0 ? (
          <p className="text-muted-foreground">
            {loading ? 'Chargement…' : level === 'all' ? 'Aucune entrée pour l’instant.' : 'Aucune entrée à ce niveau.'}
          </p>
        ) : (
          <ol>
            {filtered.map((l) => (
              <li key={l.key} className="grid grid-cols-[auto_3.75rem_1fr] gap-x-2 py-px sm:grid-cols-[auto_3.75rem_6.5rem_1fr]">
                <time className="text-muted-foreground/70 tabular-nums" dateTime={new Date(l.ts).toISOString()}>
                  {timeFmt.format(l.ts)}
                </time>
                <span className={cn('uppercase', LEVEL_CLASS[l.level])}>{LEVEL_LABEL[l.level] ?? l.level}</span>
                <span className="hidden truncate text-muted-foreground/70 sm:block">{SOURCE_LABEL[l.source] ?? l.source}</span>
                <span className={cn('break-words whitespace-pre-wrap', l.level === 'error' ? 'text-destructive' : l.level === 'warn' ? 'text-warning' : 'text-foreground/90')}>
                  {l.message}
                </span>
              </li>
            ))}
          </ol>
        )}
        {hasMore && (
          <Button variant="link" size="sm" className="mt-1 h-auto px-0 text-xs" onClick={onLoadMore} disabled={loading}>
            Afficher plus d’entrées
          </Button>
        )}
      </div>
    </div>
  );
}
