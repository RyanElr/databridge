import { KeyRound, KeySquare, LockOpen } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import type { ConnectionProfileDTO } from '@/server/types';

/** Où se trouve le mot de passe d'un profil (jamais sa valeur). */
export function SecretStorageBadge({ connection }: { connection: Pick<ConnectionProfileDTO, 'secretStorage' | 'hasSecret'> }) {
  if (connection.secretStorage === 'keyring' && connection.hasSecret) {
    return (
      <Badge variant="outline" title="Mot de passe enregistré dans le trousseau du système">
        <KeyRound aria-hidden /> Trousseau
      </Badge>
    );
  }
  if (connection.secretStorage === 'session' && connection.hasSecret) {
    return (
      <Badge variant="outline" title="Mot de passe gardé en mémoire jusqu’à l’arrêt de l’application">
        <KeySquare aria-hidden /> Cette session
      </Badge>
    );
  }
  if (connection.secretStorage !== 'none' && !connection.hasSecret) {
    return (
      <Badge variant="warning" title="Un mot de passe est attendu, mais aucun n’est disponible pour l’instant">
        <KeySquare aria-hidden /> Mot de passe requis
      </Badge>
    );
  }
  return (
    <Badge variant="outline" title="Aucun mot de passe conservé">
      <LockOpen aria-hidden /> Sans mot de passe
    </Badge>
  );
}
