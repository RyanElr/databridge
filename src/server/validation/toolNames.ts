import { escapeNsPattern } from '../process/argBuilder';
import { checkCollectionName } from './names';

/**
 * Nom de collection sûr pour les outils (`--nsInclude`, `--nsFrom/--nsTo`), définition unique
 * partagée par la migration (`migration/preflight.ts`) et la restauration
 * (`backup/restoreService.ts`) — nom valide, PAS de collection `system.*`, pas de `$`, pas de
 * caractère de contrôle, pas d'URI MongoDB dans le nom, motif d'espace de noms représentable.
 */
export function toolSafeCollectionName(name: string, db: string): boolean {
  if (!checkCollectionName(name, db).ok) return false;
  if (/mongodb(?:\+srv)?:\/\//i.test(name)) return false;
  try {
    escapeNsPattern(name);
    return true;
  } catch {
    return false;
  }
}

/** Opérateurs qui exécutent du JavaScript côté serveur. */
export const SERVER_JS_OPERATORS = ['$function', '$where', '$accumulator'] as const;

/**
 * Opérateurs JavaScript côté serveur trouvés dans une valeur (pipeline de vue, validateur…),
 * parcours borné en profondeur et en nombre de nœuds.
 */
export function findServerJsOperators(value: unknown, maxNodes = 100_000): string[] {
  const found = new Set<string>();
  const stack: { v: unknown; depth: number }[] = [{ v: value, depth: 0 }];
  let seen = 0;
  while (stack.length > 0 && seen < maxNodes) {
    const { v, depth } = stack.pop() as { v: unknown; depth: number };
    seen++;
    if (v === null || typeof v !== 'object' || depth > 200) continue;
    if (Array.isArray(v)) {
      for (const x of v) stack.push({ v: x, depth: depth + 1 });
      continue;
    }
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if ((SERVER_JS_OPERATORS as readonly string[]).includes(k)) found.add(k);
      stack.push({ v: x, depth: depth + 1 });
    }
  }
  return [...found].sort();
}
