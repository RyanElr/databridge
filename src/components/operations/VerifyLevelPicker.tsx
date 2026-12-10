'use client';

import { useId } from 'react';
import { Gauge, Hash, ScanSearch, TriangleAlert } from 'lucide-react';
import { cn } from '@/lib/utils';
import type { CompareLevel } from '@/server/types';

export type LevelContext = 'migration' | 'restore' | 'compare';

/**
 * Avertissement `dbHash` (mesuré sur MongoDB 8.3 : verrou partagé sur la base pendant tout
 * le calcul, insertions de la base bloquées). Affiché partout où l'application peut lancer
 * `dbHash` sur une base de l'utilisateur.
 */
export const DBHASH_WARNING =
  'dbHash verrouille toute la base pendant son exécution : les écritures des applications dans cette base attendent la fin du calcul, ce qui peut prendre de quelques secondes à plusieurs minutes sur une grosse base. À éviter sur une base de production en service, ou à utiliser pendant une fenêtre de maintenance.';

const ICONS = { quick: Gauge, hash: Hash, deep: ScanSearch } as const;

/** Explications honnêtes de ce que chaque niveau prouve réellement, selon le contexte. */
export const LEVEL_EXPLANATIONS: Record<LevelContext, Record<CompareLevel, { title: string; speed: string; text: string }>> = {
  migration: {
    quick: {
      title: 'Rapide',
      speed: 'Le plus rapide',
      text: 'Compare les collections, options, validateurs, index et nombres exacts de documents entre la source et la destination. Des nombres égaux ne prouvent PAS que chaque document est identique.',
    },
    hash: {
      title: 'Empreinte (dbHash)',
      speed: 'Rapide',
      text: 'Contrôles rapides, plus dbHash exécuté sur la SOURCE et sur la destination pour chaque collection. Des empreintes égales prouvent un contenu identique. Les collections dont l’empreinte diffère ou est indisponible sont comparées document par document. Peut bloquer brièvement les écritures sur la source.',
    },
    deep: {
      title: 'Approfondie',
      speed: 'Le plus lent',
      text: 'Contrôles rapides, plus une comparaison document par document du BSON brut (types et ordre des champs compris), par lectures de curseur ordinaires (sans dbHash, sans verrou). Prouve un contenu identique ; lit chaque document des deux bases.',
    },
  },
  restore: {
    quick: {
      title: 'Rapide',
      speed: 'Le plus rapide',
      text: 'Compare les collections, nombres de documents, index et options de la destination avec le contenu de l’archive. Des nombres égaux ne prouvent PAS un contenu identique.',
    },
    hash: {
      title: 'Empreinte',
      speed: 'Plus lent',
      text: 'Contrôles rapides, plus une empreinte du contenu : chaque document restauré est relu et comparé à une empreinte calculée à partir de l’archive. Prouve un contenu identique à l’octet près.',
    },
    deep: {
      title: 'Approfondie',
      speed: 'Plus lent',
      text: 'Même empreinte du contenu que le niveau Empreinte pour une restauration (chaque document est relu et comparé à l’archive).',
    },
  },
  compare: {
    quick: {
      title: 'Rapide',
      speed: 'Le plus rapide',
      text: 'Compare les listes de collections, options, validateurs, index et nombres de documents. Une comparaison rapide ne prouve jamais que les bases sont identiques : quand tout concorde, le résultat reste « non vérifié ».',
    },
    hash: {
      title: 'Empreinte (dbHash)',
      speed: 'Rapide',
      text: 'Ajoute dbHash, exécuté sur la base A et la base B, collection par collection. Des empreintes égales prouvent un contenu identique ; une empreinte différente ou indisponible entraîne une comparaison document par document. Peut bloquer brièvement les écritures sur les deux bases.',
    },
    deep: {
      title: 'Approfondie',
      speed: 'Le plus lent',
      text: 'Lit chaque document des deux côtés dans l’ordre des _id (lectures de curseur ordinaires, sans dbHash, sans verrou) et compare le BSON brut. Nombres exacts de documents manquants et différents, avec des exemples d’_id et les chemins des champs (jamais les valeurs).',
    },
  },
};

/** Choix du niveau de vérification (boutons radio natifs : clavier et lecteurs d'écran). */
export function VerifyLevelPicker({
  value,
  onChange,
  context,
  disabled,
}: {
  value: CompareLevel;
  onChange: (level: CompareLevel) => void;
  context: LevelContext;
  disabled?: boolean;
}) {
  const name = useId();
  const levels: CompareLevel[] = ['quick', 'hash', 'deep'];
  return (
    <fieldset className="grid gap-3 md:grid-cols-3" disabled={disabled}>
      <legend className="sr-only">Niveau de vérification</legend>
      {levels.map((level) => {
        const meta = LEVEL_EXPLANATIONS[context][level];
        const Icon = ICONS[level];
        const checked = value === level;
        return (
          <label
            key={level}
            className={cn(
              'flex cursor-pointer flex-col gap-2 rounded-lg border bg-card p-4 transition-colors has-[:focus-visible]:ring-[3px] has-[:focus-visible]:ring-ring/40',
              checked ? 'border-primary/60 bg-primary/5' : 'hover:border-foreground/20',
            )}
            data-level={level}
          >
            <input
              type="radio"
              name={name}
              value={level}
              checked={checked}
              onChange={() => onChange(level)}
              className="sr-only"
            />
            <span className="flex items-center justify-between gap-2">
              <span className="flex items-center gap-2 text-sm font-medium">
                <span
                  className={cn('size-3.5 shrink-0 rounded-full border', checked ? 'border-primary bg-primary shadow-[inset_0_0_0_2px_var(--card)]' : 'border-input')}
                  aria-hidden
                />
                <Icon className={cn('size-4', checked ? 'text-primary' : 'text-muted-foreground')} aria-hidden />
                {meta.title}
              </span>
              <span className="text-xs text-muted-foreground">{meta.speed}</span>
            </span>
            <span className="text-sm text-muted-foreground">{meta.text}</span>
            {level === 'hash' && context !== 'restore' && (
              <span className="flex items-start gap-1.5 text-xs text-warning" data-testid="dbhash-level-warning">
                <TriangleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden />
                Verrouille la base pendant l’exécution de dbHash.
              </span>
            )}
          </label>
        );
      })}
    </fieldset>
  );
}
